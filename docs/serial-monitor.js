/**
 * Web Serial Monitor + Auto-Discovery of [CLOUD PRINT] Device ID & Pair PIN
 * plus Improv Wi-Fi Serial Provisioning Helper.
 */

export class SerialMonitorController {
  constructor({ onLog, onStateChange, onCloudDetected }) {
    this.onLog = onLog;
    this.onStateChange = onStateChange;
    this.onCloudDetected = onCloudDetected;
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.connected = false;
    this.rxBytes = 0;
    this.txBytes = 0;
    this.rawLines = [];
    this._readBuffer = '';
    this._detected = { deviceId: '', pin: '', url: '' };
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  }

  async connect(baudRate = 115200, autoReset = false) {
    if (!SerialMonitorController.isSupported()) {
      throw new Error('Trình duyệt không hỗ trợ Web Serial API. Hãy dùng Google Chrome hoặc Microsoft Edge trên máy tính.');
    }
    this.port = await navigator.serial.requestPort();
    await this.port.open({ baudRate: Number(baudRate) || 115200 });
    this.connected = true;
    this.rxBytes = 0;
    this.txBytes = 0;
    this._readBuffer = '';
    this._detected = { deviceId: '', pin: '', url: '' };
    this._emitState();
    this.onLog(`[Hệ thống] Đã mở cổng Serial @ ${baudRate} bps`, 'sys');

    if (autoReset) {
      await this.resetBoard();
    }
    this._readLoop();
  }

  async disconnect() {
    this.connected = false;
    try {
      if (this.reader) {
        await this.reader.cancel();
        this.reader.releaseLock();
        this.reader = null;
      }
    } catch (_) {}
    try {
      if (this.writer) {
        this.writer.releaseLock();
        this.writer = null;
      }
    } catch (_) {}
    try {
      if (this.port) {
        await this.port.close();
        this.port = null;
      }
    } catch (_) {}
    this._emitState();
    this.onLog('[Hệ thống] Đã ngắt kết nối Serial.', 'sys');
  }

  async resetBoard() {
    if (!this.port || !this.connected) return;
    this.onLog('[Hệ thống] Reset ESP32-S3 (RTS)...', 'sys');
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: true });
    await sleep(120);
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
  }

  async enterBootloader() {
    if (!this.port || !this.connected) return;
    this.onLog('[Hệ thống] Đưa ESP32-S3 vào chế độ Bootloader (DTR/RTS)...', 'sys');
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: true });
    await sleep(100);
    await this.port.setSignals({ dataTerminalReady: true, requestToSend: false });
    await sleep(100);
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
  }

  async sendText(text, lineEnding = 'crlf') {
    if (!this.port || !this.connected) throw new Error('Chưa kết nối cổng Serial.');
    const suffix = lineEnding === 'crlf' ? '\r\n' : lineEnding === 'lf' ? '\n' : lineEnding === 'cr' ? '\r' : '';
    const bytes = new TextEncoder().encode(text + suffix);
    const writer = this.port.writable.getWriter();
    try {
      await writer.write(bytes);
      this.txBytes += bytes.length;
      this.onLog(`> ${text}`, 'tx');
      this._emitState();
    } finally {
      writer.releaseLock();
    }
  }

  /**
   * Sends Wi-Fi credentials directly to ESP32-S3 using standard Improv Serial v1 packet!
   * Works natively with ESP32s3_N16R8-AirPrint's components/improv_serial.
   */
  async sendImprovWifi(ssid, password) {
    if (!this.port || !this.connected) throw new Error('Hãy kết nối Serial Monitor trước khi gửi Wi-Fi.');
    const enc = new TextEncoder();
    const sb = enc.encode(ssid);
    const pb = enc.encode(password);
    // Improv RPC Command 0x01 (Send Wi-Fi Settings): [cmd=1, data_len, ssid_len, ...ssid, pass_len, ...pass]
    const payload = new Uint8Array(2 + 1 + sb.length + 1 + pb.length);
    payload[0] = 0x01; // Send Wi-Fi Settings
    payload[1] = 1 + sb.length + 1 + pb.length;
    payload[2] = sb.length;
    payload.set(sb, 3);
    payload[3 + sb.length] = pb.length;
    payload.set(pb, 4 + sb.length);

    // Frame: "IMPROV" + version(1) + type(0x03 RPC) + len + payload + checksum + '\n'
    const header = enc.encode('IMPROV');
    const frame = new Uint8Array(header.length + 3 + payload.length + 2);
    frame.set(header, 0);
    frame[6] = 0x01; // version 1
    frame[7] = 0x03; // RPC Command
    frame[8] = payload.length;
    frame.set(payload, 9);
    let sum = 0;
    for (let i = 0; i < 9 + payload.length; i++) sum = (sum + frame[i]) & 0xff;
    frame[9 + payload.length] = sum;
    frame[10 + payload.length] = 0x0a; // LF

    const writer = this.port.writable.getWriter();
    try {
      await writer.write(frame);
      this.txBytes += frame.length;
      this.onLog(`[Improv Wi-Fi] Đã gửi cấu hình Wi-Fi "${ssid}" tới ESP32-S3...`, 'sys');
      this._emitState();
    } finally {
      writer.releaseLock();
    }
  }

  async _readLoop() {
    const decoder = new TextDecoder();
    try {
      while (this.connected && this.port && this.port.readable) {
        this.reader = this.port.readable.getReader();
        try {
          while (true) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (value) {
              this.rxBytes += value.length;
              const text = decoder.decode(value, { stream: true });
              this._processChunk(text);
              this._emitState();
            }
          }
        } finally {
          if (this.reader) {
            this.reader.releaseLock();
            this.reader = null;
          }
        }
      }
    } catch (err) {
      if (this.connected) {
        this.onLog(`[Lỗi Serial] ${err.message || err}`, 'err');
      }
    } finally {
      if (this.connected) {
        await this.disconnect();
      }
    }
  }

  _processChunk(text) {
    this._readBuffer += text;
    const lines = this._readBuffer.split(/\r?\n/);
    this._readBuffer = lines.pop() || '';
    for (const raw of lines) {
      // Strip ANSI escape codes for clean detection & display
      const clean = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
      this.rawLines.push(clean);
      if (this.rawLines.length > 3000) this.rawLines.shift();
      this.onLog(clean, 'rx');
      this._inspectCloudBanner(clean);
    }
  }

  _inspectCloudBanner(line) {
    const mId = line.match(/\[CLOUD PRINT\]\s*Device ID\s*:\s*([A-Za-z0-9_-]+)/i);
    if (mId) this._detected.deviceId = mId[1].trim();
    const mPin = line.match(/\[CLOUD PRINT\]\s*Pair PIN\s*:\s*([A-Za-z0-9_-]+)/i);
    if (mPin) this._detected.pin = mPin[1].trim();
    const mUrl = line.match(/\[CLOUD PRINT\]\s*Cloud URL\s*:\s*(https?:\/\/\S+)/i);
    if (mUrl) this._detected.url = mUrl[1].trim();

    if (this._detected.deviceId && this._detected.pin && this.onCloudDetected) {
      this.onCloudDetected({ ...this._detected });
    }
  }

  _emitState() {
    if (this.onStateChange) {
      this.onStateChange({
        connected: this.connected,
        rxBytes: this.rxBytes,
        txBytes: this.txBytes,
      });
    }
  }

  exportLogText() {
    return this.rawLines.join('\n');
  }

  clear() {
    this.rawLines = [];
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
