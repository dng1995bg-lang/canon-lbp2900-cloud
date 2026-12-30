// Cloud Print Pull Client for Canon LBP 2900 / ESP32-S3 Print Server (GPL v3.0).
// Connects outbound over HTTPS to a self-hosted Cloud Print Relay server
// (no router port forwarding required) and feeds queued URF/PWG raster jobs
// directly into the local AirPrint IPP pipeline on 127.0.0.1:80.
#pragma once

#include <stdbool.h>
#include "airprint.h"

#ifndef CLOUD_PRINT_DEFAULT_URL
#define CLOUD_PRINT_DEFAULT_URL "https://canon-lbp2900-cloud.onrender.com"
#endif

// Starts the background Cloud Print polling task and loads NVS credentials.
void cloud_print_start(void);

// Handles GET /cloud, GET /api/cloud-print, and POST /api/cloud-print.
bool cloud_print_http(airprint_http_t *h, const char *method, const char *path);

// True while downloading or submitting a remote print job.
bool cloud_print_busy(void);
