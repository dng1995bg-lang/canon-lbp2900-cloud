// Cloud Print Pull Client for Canon LBP 2900 / ESP32-S3 Print Server
// Copyright (C) 2026 — Licensed under GNU GPL v3.0 (compatible with ESP32s3_N16R8-AirPrint).
//
// Architecture:
//   1. Generates deterministic Device ID (LBP2900-XXXXXX from STA MAC) and persistent
//      6-digit Pairing PIN stored in NVS namespace "cloud_cfg".
//   2. Polls POST <server_url>/api/device/poll over HTTPS using esp_crt_bundle.
//   3. When a remote job is queued:
//        - "testpage"   -> calls print_job_test_page() directly.
//        - "image/urf"  -> downloads URF raster into ESP32-S3 8MB PSRAM (for jobs <= 3 MB)
//                          or streams directly, wraps with a standard IPP 2.0 Print-Job
//                          header, and posts to local 127.0.0.1:80/ipp/web-print so the
//                          native AirPrint + Canon CAPT engine prints it identically to LAN AirPrint.
//   4. Exposes local setup page GET /cloud and JSON API GET/POST /api/cloud-print.

#include "cloud_print.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include "airprint.h"
#include "cJSON.h"
#include "cloud_update.h"
#include "esp_app_desc.h"
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/inet.h"
#include "lwip/sockets.h"
#include "nvs.h"
#include "print_job.h"
#include "printer_driver.h"
#include "usb_printer.h"
#include "wifi.h"

static const char *TAG = "cloud_print";

#define CLOUD_NVS_NS            "cloud_cfg"
#define CLOUD_URL_MAX           192
#define CLOUD_PIN_MAX           16
#define CLOUD_POLL_IDLE_MS      5000
#define CLOUD_POLL_RETRY_MS     15000
#define CLOUD_POLL_FAST_MS      1500
#define CLOUD_HTTP_TIMEOUT_MS   30000
#define CLOUD_PSRAM_BUF_LIMIT   (3U * 1024U * 1024U)
#define CLOUD_STREAM_CHUNK      4096
#define CLOUD_RESP_MAX          2048

static SemaphoreHandle_t s_lock;
static char s_device_id[24];
static char s_server_url[CLOUD_URL_MAX];
static char s_pin[CLOUD_PIN_MAX];
static bool s_enabled = true;
static bool s_started = false;
static volatile bool s_busy = false;
static volatile bool s_wake_poll = false;

static bool s_online = false;
static int64_t s_last_ok_us = 0;
static uint32_t s_jobs_done = 0;
static char s_last_err[128] = "";
static char s_state_text[64] = "Khởi động...";

typedef struct {
    char *buf;
    size_t cap;
    size_t len;
} http_buf_t;

bool cloud_print_busy(void)
{
    return s_busy;
}

static void lock_take(void)
{
    if (s_lock)
        xSemaphoreTake(s_lock, portMAX_DELAY);
}

static void lock_give(void)
{
    if (s_lock)
        xSemaphoreGive(s_lock);
}

static void set_state(bool online, const char *state_txt, const char *err_txt)
{
    lock_take();
    s_online = online;
    if (online)
        s_last_ok_us = esp_timer_get_time();
    if (state_txt)
        snprintf(s_state_text, sizeof(s_state_text), "%s", state_txt);
    if (err_txt)
        snprintf(s_last_err, sizeof(s_last_err), "%s", err_txt);
    lock_give();
}

static void trim_trailing_slash(char *url)
{
    size_t n = strlen(url);
    while (n > 0 && url[n - 1] == '/') {
        url[n - 1] = '\0';
        n--;
    }
}

static void generate_random_pin(char *out, size_t out_sz)
{
    uint32_t v = (esp_random() % 900000U) + 100000U;
    snprintf(out, out_sz, "%06lu", (unsigned long)v);
}

static esp_err_t save_config_nvs_locked(void)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(CLOUD_NVS_NS, NVS_READWRITE, &h);
    if (err != ESP_OK)
        return err;
    err = nvs_set_u8(h, "enabled", s_enabled ? 1 : 0);
    if (err == ESP_OK)
        err = nvs_set_str(h, "url", s_server_url);
    if (err == ESP_OK)
        err = nvs_set_str(h, "pin", s_pin);
    if (err == ESP_OK)
        err = nvs_commit(h);
    nvs_close(h);
    return err;
}

static void load_config_nvs(void)
{
    uint8_t mac[6] = {0};
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    snprintf(s_device_id, sizeof(s_device_id), "LBP2900-%02X%02X%02X", mac[3], mac[4], mac[5]);

    snprintf(s_server_url, sizeof(s_server_url), "%s", CLOUD_PRINT_DEFAULT_URL);
    trim_trailing_slash(s_server_url);
    s_enabled = true;
    s_pin[0] = '\0';

    nvs_handle_t h;
    bool need_save = false;
    if (nvs_open(CLOUD_NVS_NS, NVS_READONLY, &h) == ESP_OK) {
        uint8_t en = 1;
        if (nvs_get_u8(h, "enabled", &en) == ESP_OK)
            s_enabled = (en != 0);
        size_t len = sizeof(s_server_url);
        if (nvs_get_str(h, "url", s_server_url, &len) == ESP_OK && s_server_url[0]) {
            trim_trailing_slash(s_server_url);
        } else {
            snprintf(s_server_url, sizeof(s_server_url), "%s", CLOUD_PRINT_DEFAULT_URL);
            trim_trailing_slash(s_server_url);
        }
        len = sizeof(s_pin);
        if (nvs_get_str(h, "pin", s_pin, &len) != ESP_OK || strlen(s_pin) < 4) {
            generate_random_pin(s_pin, sizeof(s_pin));
            need_save = true;
        }
        nvs_close(h);
    } else {
        generate_random_pin(s_pin, sizeof(s_pin));
        need_save = true;
    }

    if (need_save)
        save_config_nvs_locked();
}

static void log_cloud_banner(void)
{
    char url[CLOUD_URL_MAX];
    char pin[CLOUD_PIN_MAX];
    bool en;
    lock_take();
    snprintf(url, sizeof(url), "%s", s_server_url);
    snprintf(pin, sizeof(pin), "%s", s_pin);
    en = s_enabled;
    lock_give();

    ESP_LOGI(TAG, "================================================");
    ESP_LOGI(TAG, "[CLOUD PRINT] Device ID : %s", s_device_id);
    ESP_LOGI(TAG, "[CLOUD PRINT] Pair PIN  : %s", pin);
    ESP_LOGI(TAG, "[CLOUD PRINT] Cloud URL : %s", url);
    ESP_LOGI(TAG, "[CLOUD PRINT] Enabled   : %s", en ? "ON" : "OFF");
    ESP_LOGI(TAG, "================================================");
}

static esp_err_t http_collect_event(esp_http_client_event_t *evt)
{
    http_buf_t *b = (http_buf_t *)evt->user_data;
    if (!b)
        return ESP_OK;
    if (evt->event_id == HTTP_EVENT_ON_DATA && evt->data_len > 0) {
        size_t avail = (b->cap > 1 && b->len < b->cap - 1) ? (b->cap - 1 - b->len) : 0;
        size_t take = ((size_t)evt->data_len < avail) ? (size_t)evt->data_len : avail;
        if (take > 0) {
            memcpy(b->buf + b->len, evt->data, take);
            b->len += take;
            b->buf[b->len] = '\0';
        }
    }
    return ESP_OK;
}

static int http_post_json(const char *full_url, const char *pin, const char *json_body,
                          char *resp_buf, size_t resp_cap)
{
    http_buf_t collect = {.buf = resp_buf, .cap = resp_cap, .len = 0};
    if (resp_buf && resp_cap > 0)
        resp_buf[0] = '\0';

    esp_http_client_config_t cfg = {
        .url = full_url,
        .method = HTTP_METHOD_POST,
        .timeout_ms = CLOUD_HTTP_TIMEOUT_MS,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .event_handler = http_collect_event,
        .user_data = &collect,
        .buffer_size = 2048,
        .buffer_size_tx = 1024,
    };
    esp_http_client_handle_t client = esp_http_client_init(&cfg);
    if (!client)
        return -1;

    esp_http_client_set_header(client, "Content-Type", "application/json");
    esp_http_client_set_header(client, "X-Device-Id", s_device_id);
    esp_http_client_set_header(client, "X-Device-Pin", pin);
    esp_http_client_set_post_field(client, json_body, (int)strlen(json_body));

    esp_err_t err = esp_http_client_perform(client);
    int status = (err == ESP_OK) ? esp_http_client_get_status_code(client) : -1;
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "HTTP POST %s failed: %s", full_url, esp_err_to_name(err));
    }
    esp_http_client_cleanup(client);
    return status;
}

static void report_job_status(const char *base_url, const char *pin, const char *job_id,
                              const char *status, const char *message)
{
    char url[CLOUD_URL_MAX + 96];
    snprintf(url, sizeof(url), "%s/api/device/jobs/%s/status", base_url, job_id);

    cJSON *root = cJSON_CreateObject();
    if (!root)
        return;
    cJSON_AddStringToObject(root, "device_id", s_device_id);
    cJSON_AddStringToObject(root, "pin", pin);
    cJSON_AddStringToObject(root, "status", status);
    cJSON_AddStringToObject(root, "message", message ? message : "");
    char *body = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!body)
        return;

    char resp[256];
    http_post_json(url, pin, body, resp, sizeof(resp));
    free(body);
}

// ---------------------------------------------------------------------------
// IPP 2.0 Print-Job header builder & local loopback submission to 127.0.0.1:80

static size_t ipp_put_u16(uint8_t *buf, size_t p, uint16_t v)
{
    buf[p++] = (uint8_t)(v >> 8);
    buf[p++] = (uint8_t)(v & 0xFF);
    return p;
}

static size_t ipp_put_u32(uint8_t *buf, size_t p, uint32_t v)
{
    buf[p++] = (uint8_t)((v >> 24) & 0xFF);
    buf[p++] = (uint8_t)((v >> 16) & 0xFF);
    buf[p++] = (uint8_t)((v >> 8) & 0xFF);
    buf[p++] = (uint8_t)(v & 0xFF);
    return p;
}

static size_t ipp_put_str_attr(uint8_t *buf, size_t cap, size_t p, uint8_t tag,
                               const char *name, const char *val)
{
    size_t nl = strlen(name);
    size_t vl = strlen(val);
    if (p + 1 + 2 + nl + 2 + vl + 1 > cap)
        return p;
    buf[p++] = tag;
    p = ipp_put_u16(buf, p, (uint16_t)nl);
    memcpy(buf + p, name, nl);
    p += nl;
    p = ipp_put_u16(buf, p, (uint16_t)vl);
    memcpy(buf + p, val, vl);
    p += vl;
    return p;
}

static size_t build_ipp_print_job_header(uint8_t *buf, size_t cap, const char *job_name,
                                         const char *doc_format)
{
    static uint32_t s_req_id = 1;
    char safe_name[64];
    snprintf(safe_name, sizeof(safe_name), "%.60s", (job_name && job_name[0]) ? job_name : "Cloud Print Job");
    const char *fmt = (doc_format && doc_format[0]) ? doc_format : "image/urf";

    size_t p = 0;
    if (cap < 32)
        return 0;
    buf[p++] = 2;  // IPP major
    buf[p++] = 0;  // IPP minor
    p = ipp_put_u16(buf, p, 0x0002);  // Print-Job
    p = ipp_put_u32(buf, p, s_req_id++);
    buf[p++] = 0x01;  // operation-attributes-tag
    p = ipp_put_str_attr(buf, cap, p, 0x47, "attributes-charset", "utf-8");
    p = ipp_put_str_attr(buf, cap, p, 0x48, "attributes-natural-language", "en");
    p = ipp_put_str_attr(buf, cap, p, 0x45, "printer-uri", "ipp://127.0.0.1/ipp/web-print");
    p = ipp_put_str_attr(buf, cap, p, 0x42, "requesting-user-name", "Cloud Print");
    p = ipp_put_str_attr(buf, cap, p, 0x42, "job-name", safe_name);
    p = ipp_put_str_attr(buf, cap, p, 0x49, "document-format", fmt);
    if (p < cap)
        buf[p++] = 0x03;  // end-of-attributes-tag
    return p;
}

static bool sock_send_all(int sock, const uint8_t *data, size_t len)
{
    size_t off = 0;
    while (off < len) {
        int n = send(sock, data + off, len - off, 0);
        if (n <= 0) {
            if (n < 0 && errno == EINTR)
                continue;
            return false;
        }
        off += (size_t)n;
    }
    return true;
}

static int open_local_ipp_socket(void)
{
    int sock = socket(AF_INET, SOCK_STREAM, 0);
    if (sock < 0)
        return -1;
    struct timeval tv = {.tv_sec = 120, .tv_usec = 0};
    setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(80);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

    if (connect(sock, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        ESP_LOGE(TAG, "connect 127.0.0.1:80 failed (errno=%d)", errno);
        close(sock);
        return -1;
    }
    return sock;
}

static bool read_local_ipp_result(int sock, char *err_out, size_t err_cap)
{
    uint8_t resp[1024];
    size_t total = 0;
    while (total < sizeof(resp) - 1) {
        int n = recv(sock, resp + total, sizeof(resp) - 1 - total, 0);
        if (n <= 0)
            break;
        total += (size_t)n;
    }
    resp[total] = '\0';
    if (total < 12) {
        snprintf(err_out, err_cap, "Không nhận được phản hồi IPP nội bộ.");
        return false;
    }
    if (strncmp((const char *)resp, "HTTP/1.1 200", 12) != 0 &&
        strncmp((const char *)resp, "HTTP/1.0 200", 12) != 0) {
        snprintf(err_out, err_cap, "Lỗi HTTP nội bộ: %.32s", (const char *)resp);
        return false;
    }
    const char *hdr_end = strstr((const char *)resp, "\r\n\r\n");
    if (!hdr_end) {
        snprintf(err_out, err_cap, "Phản hồi HTTP nội bộ thiếu phần thân IPP.");
        return false;
    }
    size_t body_off = (size_t)((hdr_end + 4) - (const char *)resp);
    if (total - body_off < 8) {
        snprintf(err_out, err_cap, "Phản hồi IPP quá ngắn.");
        return false;
    }
    uint16_t ipp_status = (uint16_t)((resp[body_off + 2] << 8) | resp[body_off + 3]);
    if (ipp_status >= 0x0100) {
        snprintf(err_out, err_cap, "Máy in từ chối lệnh (IPP 0x%04X).", ipp_status);
        return false;
    }
    return true;
}

static bool execute_remote_raster_job(const char *base_url, const char *pin,
                                      const char *job_id, const char *job_name,
                                      const char *doc_format, size_t expected_size,
                                      char *err_out, size_t err_cap)
{
    char data_url[CLOUD_URL_MAX + 96];
    snprintf(data_url, sizeof(data_url), "%s/api/device/jobs/%s/data", base_url, job_id);

    esp_http_client_config_t cfg = {
        .url = data_url,
        .method = HTTP_METHOD_GET,
        .timeout_ms = 60000,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .buffer_size = CLOUD_STREAM_CHUNK,
    };
    esp_http_client_handle_t client = esp_http_client_init(&cfg);
    if (!client) {
        snprintf(err_out, err_cap, "Không khởi tạo được kết nối HTTPS tải bản in.");
        return false;
    }
    esp_http_client_set_header(client, "X-Device-Id", s_device_id);
    esp_http_client_set_header(client, "X-Device-Pin", pin);

    esp_err_t err = esp_http_client_open(client, 0);
    if (err != ESP_OK) {
        snprintf(err_out, err_cap, "Lỗi mở kết nối tải bản in: %s", esp_err_to_name(err));
        esp_http_client_cleanup(client);
        return false;
    }
    int64_t content_len = esp_http_client_fetch_headers(client);
    int status_code = esp_http_client_get_status_code(client);
    if (status_code != 200) {
        snprintf(err_out, err_cap, "Server trả lỗi HTTP %d khi tải bản in.", status_code);
        esp_http_client_close(client);
        esp_http_client_cleanup(client);
        return false;
    }
    size_t doc_len = (content_len > 0) ? (size_t)content_len : expected_size;
    if (doc_len == 0) {
        snprintf(err_out, err_cap, "Dữ liệu bản in trống (0 byte).");
        esp_http_client_close(client);
        esp_http_client_cleanup(client);
        return false;
    }

    uint8_t ipp_hdr[384];
    size_t ipp_hdr_len = build_ipp_print_job_header(ipp_hdr, sizeof(ipp_hdr), job_name, doc_format);

    // Strategy 1 (preferred): Buffer jobs <= 3 MB into 8 MB PSRAM first so HTTPS
    // closes cleanly before Canon LBP2900 mechanical printing starts.
    uint8_t *psram_doc = NULL;
    if (doc_len <= CLOUD_PSRAM_BUF_LIMIT) {
        psram_doc = (uint8_t *)heap_caps_malloc(doc_len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    }

    if (psram_doc) {
        size_t got = 0;
        while (got < doc_len) {
            int n = esp_http_client_read(client, (char *)(psram_doc + got), (int)(doc_len - got));
            if (n < 0) {
                snprintf(err_out, err_cap, "Đứt mạng khi tải dữ liệu bản in.");
                heap_caps_free(psram_doc);
                esp_http_client_close(client);
                esp_http_client_cleanup(client);
                return false;
            }
            if (n == 0)
                break;
            got += (size_t)n;
        }
        esp_http_client_close(client);
        esp_http_client_cleanup(client);

        if (got == 0) {
            snprintf(err_out, err_cap, "Không đọc được dữ liệu bản in.");
            heap_caps_free(psram_doc);
            return false;
        }
        doc_len = got;
        ESP_LOGI(TAG, "Downloaded %u bytes into PSRAM; forwarding to local AirPrint IPP", (unsigned)doc_len);
        report_job_status(base_url, pin, job_id, "printing", "Đã tải xong dữ liệu, đang in ra máy in Canon...");

        int sock = open_local_ipp_socket();
        if (sock < 0) {
            snprintf(err_out, err_cap, "Không kết nối được dịch vụ AirPrint nội bộ (127.0.0.1:80).");
            heap_caps_free(psram_doc);
            return false;
        }
        char http_hdr[256];
        int hlen = snprintf(http_hdr, sizeof(http_hdr),
                            "POST /ipp/web-print HTTP/1.1\r\n"
                            "Host: 127.0.0.1\r\n"
                            "Content-Type: application/ipp\r\n"
                            "Content-Length: %lu\r\n"
                            "Connection: close\r\n\r\n",
                            (unsigned long)(ipp_hdr_len + doc_len));
        bool ok = sock_send_all(sock, (const uint8_t *)http_hdr, (size_t)hlen) &&
                  sock_send_all(sock, ipp_hdr, ipp_hdr_len) &&
                  sock_send_all(sock, psram_doc, doc_len);
        heap_caps_free(psram_doc);
        if (!ok) {
            snprintf(err_out, err_cap, "Lỗi gửi dữ liệu tới máy in nội bộ.");
            close(sock);
            return false;
        }
        ok = read_local_ipp_result(sock, err_out, err_cap);
        close(sock);
        return ok;
    }

    // Strategy 2 (fallback for > 3 MB jobs): Stream chunk-by-chunk directly into 127.0.0.1:80.
    ESP_LOGI(TAG, "Streaming large job (%u bytes) directly into local AirPrint IPP", (unsigned)doc_len);
    int sock = open_local_ipp_socket();
    if (sock < 0) {
        snprintf(err_out, err_cap, "Không kết nối được dịch vụ AirPrint nội bộ.");
        esp_http_client_close(client);
        esp_http_client_cleanup(client);
        return false;
    }
    uint8_t *chunk = (uint8_t *)malloc(CLOUD_STREAM_CHUNK);
    if (!chunk) {
        snprintf(err_out, err_cap, "Thiếu bộ nhớ đệm 4KB.");
        close(sock);
        esp_http_client_close(client);
        esp_http_client_cleanup(client);
        return false;
    }
    char http_hdr[256];
    int hlen = snprintf(http_hdr, sizeof(http_hdr),
                        "POST /ipp/web-print HTTP/1.1\r\n"
                        "Host: 127.0.0.1\r\n"
                        "Content-Type: application/ipp\r\n"
                        "Content-Length: %lu\r\n"
                        "Connection: close\r\n\r\n",
                        (unsigned long)(ipp_hdr_len + doc_len));
    bool ok = sock_send_all(sock, (const uint8_t *)http_hdr, (size_t)hlen) &&
              sock_send_all(sock, ipp_hdr, ipp_hdr_len);
    size_t sent = 0;
    while (ok && sent < doc_len) {
        size_t want = doc_len - sent;
        if (want > CLOUD_STREAM_CHUNK)
            want = CLOUD_STREAM_CHUNK;
        int n = esp_http_client_read(client, (char *)chunk, (int)want);
        if (n <= 0) {
            ok = false;
            snprintf(err_out, err_cap, "Đứt mạng giữa chừng khi stream bản in lớn.");
            break;
        }
        if (!sock_send_all(sock, chunk, (size_t)n)) {
            ok = false;
            snprintf(err_out, err_cap, "Lỗi ghi dữ liệu vào dịch vụ in nội bộ.");
            break;
        }
        sent += (size_t)n;
    }
    free(chunk);
    esp_http_client_close(client);
    esp_http_client_cleanup(client);
    if (ok)
        ok = read_local_ipp_result(sock, err_out, err_cap);
    close(sock);
    return ok;
}

static bool execute_remote_testpage(char *err_out, size_t err_cap)
{
    if (!usb_printer_connected() || !print_job_supported()) {
        snprintf(err_out, err_cap, "Chưa phát hiện máy in Canon cắm vào cổng USB OTG của ESP32-S3.");
        return false;
    }
    print_stats_t st = {0};
    esp_err_t err = print_job_test_page(false, print_job_default_dpi(), &st);
    if (err != ESP_OK) {
        snprintf(err_out, err_cap, "In trang thử nghiệm thất bại (%s).", esp_err_to_name(err));
        return false;
    }
    return true;
}

static void cloud_print_task(void *arg)
{
    (void)arg;
    bool banner_printed = false;
    int fail_streak = 0;
    char *resp = (char *)malloc(CLOUD_RESP_MAX);
    if (!resp) {
        ESP_LOGE(TAG, "OOM allocating poll response buffer");
        vTaskDelete(NULL);
        return;
    }

    while (1) {
        if (!wifi_connected()) {
            set_state(false, "Đang chờ kết nối Wi-Fi...", "");
            vTaskDelay(pdMS_TO_TICKS(2000));
            continue;
        }

        if (!banner_printed) {
            banner_printed = true;
            log_cloud_banner();
        }

        char base_url[CLOUD_URL_MAX];
        char pin[CLOUD_PIN_MAX];
        bool en;
        lock_take();
        snprintf(base_url, sizeof(base_url), "%s", s_server_url);
        snprintf(pin, sizeof(pin), "%s", s_pin);
        en = s_enabled;
        lock_give();

        if (!en || !base_url[0]) {
            set_state(false, "Đã tắt In Từ Xa (Cloud Print).", "");
            vTaskDelay(pdMS_TO_TICKS(3000));
            continue;
        }

        if (cloud_update_busy()) {
            vTaskDelay(pdMS_TO_TICKS(3000));
            continue;
        }

        airprint_activity_t act;
        memset(&act, 0, sizeof(act));
        bool have_act = (airprint_get_activity(&act) == 0);
        bool printer_busy = wifi_print_busy() || usb_printer_job_active() || (have_act && act.status.busy);
        bool printer_conn = have_act ? act.status.connected : (usb_printer_connected() && print_job_supported());
        const printer_driver_t *drv = print_job_driver();
        char ip[24] = "";
        wifi_get_ip(ip, sizeof(ip));
        const esp_app_desc_t *app = esp_app_get_description();

        cJSON *payload = cJSON_CreateObject();
        if (payload) {
            cJSON_AddStringToObject(payload, "device_id", s_device_id);
            cJSON_AddStringToObject(payload, "pin", pin);
            cJSON_AddStringToObject(payload, "firmware", app ? app->version : "cloud");
            cJSON_AddBoolToObject(payload, "printer_connected", printer_conn);
            cJSON_AddBoolToObject(payload, "printer_busy", printer_busy);
            cJSON_AddStringToObject(payload, "printer_name", drv ? drv->make_model : "Canon LBP2900");
            cJSON_AddNumberToObject(payload, "printer_state", have_act ? act.state : 3);
            cJSON_AddStringToObject(payload, "printer_message", have_act ? act.status.message : "");
            cJSON_AddStringToObject(payload, "ip", ip);
            cJSON_AddNumberToObject(payload, "rssi", wifi_rssi());
            cJSON_AddNumberToObject(payload, "free_heap", (double)esp_get_free_heap_size());
            cJSON_AddNumberToObject(payload, "free_psram", (double)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
        }
        char *body = payload ? cJSON_PrintUnformatted(payload) : NULL;
        cJSON_Delete(payload);

        int delay_ms = CLOUD_POLL_IDLE_MS;
        if (body) {
            char poll_url[CLOUD_URL_MAX + 32];
            snprintf(poll_url, sizeof(poll_url), "%s/api/device/poll", base_url);
            int code = http_post_json(poll_url, pin, body, resp, CLOUD_RESP_MAX);
            free(body);

            if (code == 200) {
                fail_streak = 0;
                set_state(true, "Đã kết nối Cloud Print", "");

                cJSON *root = cJSON_Parse(resp);
                cJSON *job = root ? cJSON_GetObjectItemCaseSensitive(root, "job") : NULL;
                if (cJSON_IsObject(job) && !printer_busy) {
                    cJSON *jid = cJSON_GetObjectItemCaseSensitive(job, "id");
                    cJSON *jname = cJSON_GetObjectItemCaseSensitive(job, "name");
                    cJSON *jfmt = cJSON_GetObjectItemCaseSensitive(job, "format");
                    cJSON *jsize = cJSON_GetObjectItemCaseSensitive(job, "size");

                    if (cJSON_IsString(jid) && jid->valuestring[0]) {
                        char job_id[64], job_name[96], job_fmt[48];
                        snprintf(job_id, sizeof(job_id), "%s", jid->valuestring);
                        snprintf(job_name, sizeof(job_name), "%s",
                                 cJSON_IsString(jname) ? jname->valuestring : "Remote Print");
                        snprintf(job_fmt, sizeof(job_fmt), "%s",
                                 cJSON_IsString(jfmt) ? jfmt->valuestring : "image/urf");
                        size_t expected_sz = cJSON_IsNumber(jsize) && jsize->valuedouble > 0
                                                 ? (size_t)jsize->valuedouble
                                                 : 0;
                        cJSON_Delete(root);
                        root = NULL;

                        s_busy = true;
                        set_state(true, "Đang xử lý lệnh in từ xa...", "");
                        char err_msg[128] = "";
                        bool ok = false;

                        if (strcmp(job_fmt, "testpage") == 0) {
                            report_job_status(base_url, pin, job_id, "printing",
                                              "Đang in trang thử nghiệm trên máy in...");
                            ok = execute_remote_testpage(err_msg, sizeof(err_msg));
                        } else {
                            report_job_status(base_url, pin, job_id, "downloading",
                                              "ESP32-S3 đang tải bản in từ Cloud...");
                            ok = execute_remote_raster_job(base_url, pin, job_id, job_name,
                                                           job_fmt, expected_sz, err_msg, sizeof(err_msg));
                        }

                        if (ok) {
                            lock_take();
                            s_jobs_done++;
                            lock_give();
                            report_job_status(base_url, pin, job_id, "completed",
                                              "Đã in xong thành công!");
                            set_state(true, "Đã kết nối Cloud Print", "");
                        } else {
                            report_job_status(base_url, pin, job_id, "failed",
                                              err_msg[0] ? err_msg : "In thất bại.");
                            set_state(true, "Lệnh in gần nhất lỗi", err_msg);
                        }
                        s_busy = false;
                        delay_ms = CLOUD_POLL_FAST_MS;
                    }
                }
                cJSON_Delete(root);
            } else {
                fail_streak++;
                char emsg[96];
                if (code < 0)
                    snprintf(emsg, sizeof(emsg), "Không kết nối được server Cloud (đang thử lại)...");
                else
                    snprintf(emsg, sizeof(emsg), "Server Cloud trả HTTP %d", code);
                set_state(false, "Mất kết nối tạm thời với Cloud", emsg);
                delay_ms = (fail_streak >= 3) ? CLOUD_POLL_RETRY_MS : CLOUD_POLL_IDLE_MS;
            }
        }

        // Responsive sleep so config changes trigger an immediate re-poll
        int waited = 0;
        while (waited < delay_ms && !s_wake_poll) {
            vTaskDelay(pdMS_TO_TICKS(250));
            waited += 250;
        }
        s_wake_poll = false;
    }
}

void cloud_print_start(void)
{
    if (s_started)
        return;
    s_started = true;
    s_lock = xSemaphoreCreateMutex();
    load_config_nvs();
    log_cloud_banner();
    xTaskCreate(cloud_print_task, "cloud_print", 10240, NULL, 3, NULL);
}

// ---------------------------------------------------------------------------
// Local Web UI (/cloud) & JSON API (/api/cloud-print)

static void send_cloud_json(airprint_http_t *h, const char *status, const char *msg)
{
    char url[CLOUD_URL_MAX];
    char pin[CLOUD_PIN_MAX];
    char st_txt[64];
    char err_txt[128];
    bool en, online;
    int64_t last_ok;
    uint32_t done;

    lock_take();
    snprintf(url, sizeof(url), "%s", s_server_url);
    snprintf(pin, sizeof(pin), "%s", s_pin);
    snprintf(st_txt, sizeof(st_txt), "%s", s_state_text);
    snprintf(err_txt, sizeof(err_txt), "%s", s_last_err);
    en = s_enabled;
    online = s_online;
    last_ok = s_last_ok_us;
    done = s_jobs_done;
    lock_give();

    char ip[24] = "";
    wifi_get_ip(ip, sizeof(ip));
    const printer_driver_t *drv = print_job_driver();
    int64_t ago = last_ok > 0 ? (esp_timer_get_time() - last_ok) / 1000000LL : -1;

    cJSON *root = cJSON_CreateObject();
    if (!root) {
        airprint_http_send(h, "500 Internal Server Error", "application/json", "{\"ok\":false}", 12);
        return;
    }
    cJSON_AddBoolToObject(root, "ok", status[0] == '2');
    cJSON_AddStringToObject(root, "device_id", s_device_id);
    cJSON_AddStringToObject(root, "pin", pin);
    cJSON_AddStringToObject(root, "server_url", url);
    cJSON_AddBoolToObject(root, "enabled", en);
    cJSON_AddBoolToObject(root, "online", online);
    cJSON_AddNumberToObject(root, "last_poll_ago_s", (double)ago);
    cJSON_AddNumberToObject(root, "jobs_completed", (double)done);
    cJSON_AddStringToObject(root, "state_text", st_txt);
    cJSON_AddStringToObject(root, "last_error", err_txt);
    cJSON_AddBoolToObject(root, "printer_connected", usb_printer_connected() && print_job_supported());
    cJSON_AddStringToObject(root, "printer_name", drv ? drv->make_model : "Canon LBP2900");
    cJSON_AddStringToObject(root, "ip", ip);
    cJSON_AddNumberToObject(root, "rssi", wifi_rssi());
    if (msg && msg[0])
        cJSON_AddStringToObject(root, "message", msg);

    char *out = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!out) {
        airprint_http_send(h, "500 Internal Server Error", "application/json", "{\"ok\":false}", 12);
        return;
    }
    airprint_http_send_ex(h, status, "application/json", "Cache-Control: no-store\r\n", out, strlen(out));
    free(out);
}

static const char CLOUD_HTML[] =
    "<!doctype html><html lang=\"vi\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>In Từ Xa — Canon LBP 2900 Cloud Print</title>"
    "<style>"
    "*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;"
    "background:#0b1020;color:#e5edf9;min-height:100vh;padding:20px}"
    ".wrap{max-width:620px;margin:0 auto}.card{background:#121a2f;border:1px solid #243354;"
    "border-radius:16px;padding:20px;margin-bottom:16px;box-shadow:0 12px 32px rgba(0,0,0,.35)}"
    "h1{margin:0 0 6px;font-size:22px}.sub{color:#94a3b8;font-size:14px;margin:0 0 16px}"
    ".row{display:flex;gap:12px;flex-wrap:wrap;align-items:center;justify-content:space-between}"
    ".pill{display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;"
    "font-size:13px;font-weight:600;background:#1e293b;color:#cbd5e1}"
    ".pill.on{background:rgba(16,185,129,.18);color:#34d399;border:1px solid rgba(52,211,153,.35)}"
    ".pill.off{background:rgba(245,158,11,.15);color:#fbbf24;border:1px solid rgba(251,191,36,.3)}"
    ".cred{background:#090e1c;border:1px solid #243354;border-radius:12px;padding:14px;margin:10px 0}"
    ".lbl{font-size:12px;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em}"
    ".val{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:22px;font-weight:700;color:#38bdf8;margin-top:4px}"
    "label{display:block;font-size:13px;color:#cbd5e1;margin:12px 0 6px;font-weight:600}"
    "input[type=text]{width:100%;padding:11px 12px;border-radius:10px;border:1px solid #334155;"
    "background:#090e1c;color:#f8fafc;font-size:14px}"
    ".btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:11px 16px;"
    "border-radius:10px;border:0;font-weight:700;font-size:14px;cursor:pointer;text-decoration:none}"
    ".btn-pri{background:linear-gradient(135deg,#0ea5e9,#2563eb);color:#fff}"
    ".btn-ok{background:linear-gradient(135deg,#10b981,#059669);color:#fff;width:100%;margin-top:8px}"
    ".btn-sec{background:#1e293b;color:#e2e8f0;border:1px solid #334155}"
    ".msg{margin-top:10px;font-size:13px;color:#34d399;min-height:18px}"
    "a.back{color:#38bdf8;text-decoration:none;font-size:14px;display:inline-block;margin-bottom:12px}"
    "</style></head><body><div class=\"wrap\">"
    "<a class=\"back\" href=\"/\">← Quay lại giao diện AirPrint nội bộ</a>"
    "<div class=\"card\"><div class=\"row\"><div><h1>☁️ In Từ Xa (Cloud Print)</h1>"
    "<p class=\"sub\">In tài liệu từ mọi nơi qua Internet tới Canon LBP 2900 không cần mở port Router</p></div>"
    "<span id=\"badge\" class=\"pill\">Đang tải...</span></div>"
    "<div class=\"cred\"><div class=\"lbl\">Mã thiết bị (Device ID)</div><div id=\"did\" class=\"val\">...</div></div>"
    "<div class=\"cred\"><div class=\"lbl\">Mã ghép nối bảo mật (Pair PIN)</div><div id=\"pinv\" class=\"val\">...</div></div>"
    "<a id=\"pairLink\" class=\"btn btn-ok\" href=\"#\" target=\"_blank\">🚀 Mở Web In Từ Xa & Ghép nối 1 chạm</a>"
    "<div id=\"meta\" class=\"sub\" style=\"margin-top:12px;margin-bottom:0\"></div></div>"
    "<div class=\"card\"><h2 style=\"margin:0 0 8px;font-size:16px\">Cấu hình máy chủ Cloud</h2>"
    "<label><input id=\"en\" type=\"checkbox\"> Bật tính năng In Từ Xa (Cloud Print)</label>"
    "<label for=\"url\">Địa chỉ Cloud Server (HTTPS)</label><input id=\"url\" type=\"text\" placeholder=\"https://...\">"
    "<label for=\"pinIn\">Đổi mã PIN ghép nối (4-12 ký tự)</label><input id=\"pinIn\" type=\"text\" maxlength=\"12\">"
    "<div class=\"row\" style=\"margin-top:14px\">"
    "<button class=\"btn btn-pri\" onclick=\"save(false)\">💾 Lưu cấu hình</button>"
    "<button class=\"btn btn-sec\" onclick=\"save(true)\">🔄 Tạo mã PIN ngẫu nhiên</button></div>"
    "<div id=\"msg\" class=\"msg\"></div></div></div>"
    "<script>"
    "async function load(){const r=await fetch('/api/cloud-print');const d=await r.json();"
    "document.getElementById('did').textContent=d.device_id;"
    "document.getElementById('pinv').textContent=d.pin;"
    "document.getElementById('en').checked=d.enabled;"
    "document.getElementById('url').value=d.server_url;"
    "document.getElementById('pinIn').value=d.pin;"
    "const b=document.getElementById('badge');b.className='pill '+(d.online?'on':'off');"
    "b.textContent=d.online?'● Online Cloud':'○ '+(d.state_text||'Offline');"
    "document.getElementById('pairLink').href=d.server_url+'/?pair='+encodeURIComponent(d.device_id)+'&pin='+encodeURIComponent(d.pin);"
    "document.getElementById('meta').textContent='Máy in: '+(d.printer_connected?d.printer_name+' (Sẵn sàng)':'Chưa cắm máy in USB')+"
    "' • Đã in từ xa: '+d.jobs_completed+' lệnh'+(d.last_error?' • Lỗi: '+d.last_error:'');}"
    "async function save(regen){const body={enabled:document.getElementById('en').checked,"
    "server_url:document.getElementById('url').value.trim(),pin:document.getElementById('pinIn').value.trim(),regenerate_pin:regen};"
    "const r=await fetch('/api/cloud-print',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});"
    "const d=await r.json();document.getElementById('msg').textContent=d.message||(d.ok?'Đã lưu!':'Lỗi lưu cấu hình.');load();}"
    "load();setInterval(load,4000);"
    "</script></body></html>";

bool cloud_print_http(airprint_http_t *h, const char *method, const char *path)
{
    size_t plen = strcspn(path, "?#");
    if (plen == 6 && strncmp(path, "/cloud", 6) == 0) {
        if (strcmp(method, "GET") != 0 && strcmp(method, "HEAD") != 0)
            return false;
        airprint_http_send_ex(h, "200 OK", "text/html; charset=utf-8",
                              "Cache-Control: no-store\r\n", CLOUD_HTML, sizeof(CLOUD_HTML) - 1);
        return true;
    }

    if (plen != 16 || strncmp(path, "/api/cloud-print", 16) != 0)
        return false;

    if (strcmp(method, "GET") == 0) {
        send_cloud_json(h, "200 OK", NULL);
        return true;
    }
    if (strcmp(method, "POST") != 0) {
        send_cloud_json(h, "405 Method Not Allowed", "Chỉ hỗ trợ GET/POST.");
        return true;
    }

    char body[512];
    int n = airprint_http_read_body(h, body, sizeof(body) - 1);
    if (n <= 0 || (size_t)n >= sizeof(body) - 1) {
        send_cloud_json(h, "400 Bad Request", "Dữ liệu JSON không hợp lệ.");
        return true;
    }
    body[n] = '\0';

    cJSON *j = cJSON_ParseWithLength(body, (size_t)n);
    if (!j) {
        send_cloud_json(h, "400 Bad Request", "Không phân tích được JSON.");
        return true;
    }

    char new_url[CLOUD_URL_MAX];
    char new_pin[CLOUD_PIN_MAX];
    bool new_en;

    lock_take();
    snprintf(new_url, sizeof(new_url), "%s", s_server_url);
    snprintf(new_pin, sizeof(new_pin), "%s", s_pin);
    new_en = s_enabled;
    lock_give();

    cJSON *en_it = cJSON_GetObjectItemCaseSensitive(j, "enabled");
    if (cJSON_IsBool(en_it))
        new_en = cJSON_IsTrue(en_it);

    cJSON *url_it = cJSON_GetObjectItemCaseSensitive(j, "server_url");
    if (cJSON_IsString(url_it) && url_it->valuestring[0]) {
        const char *u = url_it->valuestring;
        if (strncmp(u, "https://", 8) != 0 && strncmp(u, "http://", 7) != 0) {
            cJSON_Delete(j);
            send_cloud_json(h, "400 Bad Request", "URL phải bắt đầu bằng https:// hoặc http://.");
            return true;
        }
        if (strlen(u) >= sizeof(new_url)) {
            cJSON_Delete(j);
            send_cloud_json(h, "400 Bad Request", "URL quá dài.");
            return true;
        }
        snprintf(new_url, sizeof(new_url), "%s", u);
        trim_trailing_slash(new_url);
    }

    cJSON *regen_it = cJSON_GetObjectItemCaseSensitive(j, "regenerate_pin");
    if (cJSON_IsBool(regen_it) && cJSON_IsTrue(regen_it)) {
        generate_random_pin(new_pin, sizeof(new_pin));
    } else {
        cJSON *pin_it = cJSON_GetObjectItemCaseSensitive(j, "pin");
        if (cJSON_IsString(pin_it) && pin_it->valuestring[0]) {
            size_t pl = strlen(pin_it->valuestring);
            if (pl < 4 || pl > 12) {
                cJSON_Delete(j);
                send_cloud_json(h, "400 Bad Request", "Mã PIN phải dài từ 4 đến 12 ký tự.");
                return true;
            }
            for (size_t i = 0; i < pl; i++) {
                char c = pin_it->valuestring[i];
                bool okc = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') ||
                           (c >= 'A' && c <= 'Z') || c == '-' || c == '_';
                if (!okc) {
                    cJSON_Delete(j);
                    send_cloud_json(h, "400 Bad Request", "Mã PIN chỉ chứa chữ, số, '-' hoặc '_'.");
                    return true;
                }
            }
            snprintf(new_pin, sizeof(new_pin), "%s", pin_it->valuestring);
        }
    }
    cJSON_Delete(j);

    lock_take();
    s_enabled = new_en;
    snprintf(s_server_url, sizeof(s_server_url), "%s", new_url);
    snprintf(s_pin, sizeof(s_pin), "%s", new_pin);
    esp_err_t serr = save_config_nvs_locked();
    lock_give();

    if (serr != ESP_OK) {
        send_cloud_json(h, "500 Internal Server Error", "Không lưu được cấu hình vào NVS.");
        return true;
    }

    s_wake_poll = true;
    log_cloud_banner();
    send_cloud_json(h, "200 OK", "Đã lưu cấu hình In Từ Xa và kết nối lại!");
    return true;
}
