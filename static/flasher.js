/**
 * ESP32 / ESP32-S3 Web Serial Flasher built on official open-source esptool-js.
 * Supports multi-partition catalog images, exact chip/flash-size diagnostics,
 * and custom local .bin files (single or 4-part).
 */

import { ESPLoader, Transport } from './vendor/esptool-bundle.js';

function uint8ToBinaryString(bytes) {
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return out;
}

export class EspWebFlasher {
  constructor({ onLog, onProgress, onStateChange }) {
    this.onLog = onLog;
    this.onProgress = onProgress;
    this.onStateChange = onStateChange;
    this.port = null;
    this.transport = null;
    this.loader = null;
    this.chipName = '';
    this.macAddr = '';
    this.flashSizeKb = 0;
    this.connected = false;
    this.flashing = false;
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  }

  _terminal() {
    const self = this;
    return {
      clean() {},
      writeLine(data) {
        if (data && data.trim()) self.onLog(data.trim(), 'rx');
      },
      write(data) {
        if (data && data.trim()) self.onLog(data.trim(), 'rx');
      },
    };
  }

  async connect(baudrate = 460800) {
    if (!EspWebFlasher.isSupported()) {
      throw new Error('Trình duyệt không hỗ trợ Web Serial API. Vui lòng dùng Google Chrome hoặc Microsoft Edge trên máy tính.');
    }
    if (this.connected) await this.disconnect();

    this.onLog(`[Flasher] Đang yêu cầu chọn cổng USB Serial...`, 'sys');
    this.port = await navigator.serial.requestPort();
    this.transport = new Transport(this.port, true);

    const opts = {
      transport: this.transport,
      baudrate: Number(baudrate) || 460800,
      romBaudrate: 115200,
      terminal: this._terminal(),
    };
    this.loader = new ESPLoader(opts);
    this.onLog(`[Flasher] Đang kết nối và đọc thông số chip ESP32 (${baudrate} bps)...`, 'sys');
    this.chipName = await this.loader.main();
    try {
      this.macAddr = await this.loader.chip.readMac(this.loader);
    } catch (_) {
      this.macAddr = '';
    }
    try {
      this.flashSizeKb = await this.loader.getFlashSize();
    } catch (_) {
      this.flashSizeKb = 0;
    }
    this.connected = true;
    this._emitState();
    const flashLabel = this.flashSizeKb ? ` • Flash ${Math.round(this.flashSizeKb / 1024)} MB` : '';
    this.onLog(`[Flasher] ✅ Đã kết nối: ${this.chipName}${flashLabel}${this.macAddr ? ` • MAC ${this.macAddr}` : ''}`, 'ok');
    return { chipName: this.chipName, macAddr: this.macAddr, flashSizeKb: this.flashSizeKb };
  }

  async disconnect() {
    this.connected = false;
    try {
      if (this.transport) await this.transport.disconnect();
    } catch (_) {}
    try {
      if (this.port && this.port.readable) await this.port.close();
    } catch (_) {}
    this.transport = null;
    this.loader = null;
    this.port = null;
    this.chipName = '';
    this.macAddr = '';
    this.flashSizeKb = 0;
    this._emitState();
    this.onLog('[Flasher] Đã ngắt kết nối cổng USB.', 'sys');
  }

  async flashParts(parts, { eraseAll = false, flashMode = 'keep', flashFreq = 'keep' } = {}) {
    if (!this.connected || !this.loader) {
      throw new Error('Chưa kết nối mạch ESP32. Hãy bấm "Kết nối ESP32" trước.');
    }
    if (this.flashing) throw new Error('Đang trong quá trình nạp Firmware.');
    if (!parts || !parts.length) throw new Error('Chưa chọn file Firmware để nạp.');

    this.flashing = true;
    this._emitState();
    try {
      const fileArray = [];
      let totalAllBytes = 0;

      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        let bytes = part.bytes;
        if (!bytes && part.url) {
          this.onLog(`[Tải về] Đang tải ${part.name} (offset 0x${part.offset.toString(16)})...`, 'sys');
          const res = await fetch(part.url, { cache: 'no-store' });
          if (!res.ok) throw new Error(`Không tải được ${part.name} (HTTP ${res.status})`);
          bytes = new Uint8Array(await res.arrayBuffer());
        }
        if (!bytes || !bytes.length) throw new Error(`File ${part.name} bị rỗng.`);
        totalAllBytes += bytes.length;
        fileArray.push({
          data: uint8ToBinaryString(bytes),
          address: Number(part.offset),
          size: bytes.length,
          name: part.name,
        });
      }

      if (eraseAll) {
        this.onLog('[Flash] Đang xóa toàn bộ bộ nhớ Flash (Clean Flash)...', 'sys');
      }
      this.onLog(`[Flash] Bắt đầu nạp ${fileArray.length} phân vùng (tổng ${(totalAllBytes / 1024).toFixed(1)} KB)...`, 'sys');

      const completedSizes = new Array(fileArray.length).fill(0);
      await this.loader.writeFlash({
        fileArray: fileArray.map((f) => ({ data: f.data, address: f.address })),
        flashSize: 'keep',
        flashMode,
        flashFreq,
        eraseAll,
        compress: true,
        reportProgress: (fileIndex, written, total) => {
          completedSizes[fileIndex] = written;
          const sumWritten = completedSizes.reduce((a, b) => a + b, 0);
          const pct = Math.min(100, Math.round((sumWritten / Math.max(1, totalAllBytes)) * 100));
          const partPct = Math.min(100, Math.round((written / Math.max(1, total)) * 100));
          if (this.onProgress) {
            this.onProgress({
              overallPct: pct,
              partIndex: fileIndex,
              partName: fileArray[fileIndex].name,
              partPct,
              written: sumWritten,
              total: totalAllBytes,
            });
          }
        },
      });

      this.onLog('[Flash] ✅ Nạp xong toàn bộ phân vùng! Đang khởi động lại mạch ESP32...', 'ok');
      try {
        await this.loader.after('hard_reset');
      } catch (_) {
        try {
          await this.transport.setDTR(false);
          await this.transport.setRTS(true);
          await new Promise((r) => setTimeout(r, 120));
          await this.transport.setRTS(false);
        } catch (__) {}
      }
      this.onLog('[Flash] 🎉 Hoàn tất! Chuyển sang tab Serial Monitor để xem Device ID & Pair PIN hoặc gửi Wi-Fi qua USB.', 'ok');
    } finally {
      this.flashing = false;
      this._emitState();
    }
  }

  _emitState() {
    if (this.onStateChange) {
      this.onStateChange({
        connected: this.connected,
        flashing: this.flashing,
        chipName: this.chipName,
        macAddr: this.macAddr,
        flashSizeKb: this.flashSizeKb,
      });
    }
  }
}
