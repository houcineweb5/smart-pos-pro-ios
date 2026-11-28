import { BleClient, numbersToDataView } from '@capacitor-community/bluetooth-le';
import { PdfDocumentMeta, paintDocumentContentOnContext, loadLogoImage } from './printService';

// Known BLE Service and Characteristic UUIDs for Milestone MHT printers (and standard POS BLE printers)
export const KNOWN_BLE_SERVICES = [
  '0000ffe0-0000-1000-8000-00805f9b34fb', // Milestone / Standard Serial BLE
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // ISSC Microchip BLE (Milestone MHT-P29L alternate)
  '000018f0-0000-1000-8000-00805f9b34fb', // Standard POS Receipt Service
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Alternate POS BLE
];

export const KNOWN_BLE_WRITE_CHARACTERISTICS = [
  '0000ffe1-0000-1000-8000-00805f9b34fb',
  '49535343-8841-43f4-a8d4-ecbe34729bb3',
  '49535343-1e4d-4bd9-ba61-23c647249616',
  '00002af1-0000-1000-8000-00805f9b34fb',
  'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f',
];

export interface BleDeviceInfo {
  id: string;
  name: string;
  serviceUuid?: string;
  characteristicUuid?: string;
}

export class BlePrinterService {
  private static cachedDevice: BleDeviceInfo | null = null;
  private static webBluetoothServer: any = null;
  private static webCharacteristic: any = null;
  private static isInitialized = false;

  /**
   * Checks whether the current platform supports BLE:
   * - iOS / Android native (via Capacitor BLE)
   * - Windows / Mac (via Web Bluetooth in Chrome / Edge)
   */
  public static isSupported(): boolean {
    if (typeof window === 'undefined') return false;
    const isCapacitorNative =
      typeof (window as any).Capacitor !== 'undefined' &&
      Boolean((window as any).Capacitor?.isNativePlatform?.() ?? (window as any).Capacitor?.isNative);
    if (isCapacitorNative) return true;
    return typeof (navigator as any).bluetooth !== 'undefined';
  }

  /**
   * Initializes Capacitor BLE client if running on native mobile.
   */
  private static async ensureInitialized(): Promise<void> {
    if (this.isInitialized) return;
    const isCapacitorNative =
      typeof (window as any).Capacitor !== 'undefined' &&
      Boolean((window as any).Capacitor?.isNativePlatform?.() ?? (window as any).Capacitor?.isNative);
    if (isCapacitorNative) {
      try {
        await BleClient.initialize();
        this.isInitialized = true;
      } catch (e) {
        console.warn('Capacitor BleClient initialize warning:', e);
      }
    } else {
      this.isInitialized = true;
    }
  }

  /**
   * Scans and pairs with a portable thermal printer (e.g. Milestone MHT-P29L).
   * Works on iOS, Android, Windows (Chrome/Edge), and Mac (Chrome/Edge).
   */
  public static async scanAndConnect(): Promise<BleDeviceInfo> {
    await this.ensureInitialized();

    const isCapacitorNative =
      typeof (window as any).Capacitor !== 'undefined' &&
      Boolean((window as any).Capacitor?.isNativePlatform?.() ?? (window as any).Capacitor?.isNative);

    if (isCapacitorNative) {
      // 1. Mobile Native (iOS / Android) via Capacitor BLE
      try {
        const device = await BleClient.requestDevice({
          optionalServices: KNOWN_BLE_SERVICES,
        });

        if (!device || !device.deviceId) {
          throw new Error('لم يتم اختيار أي جهاز');
        }

        await BleClient.connect(device.deviceId, () => {
          console.log('Bluetooth Printer disconnected');
          this.cachedDevice = null;
        });

        // Discover services
        const services = await BleClient.getServices(device.deviceId);
        let foundService: string | undefined;
        let foundChar: string | undefined;

        for (const s of services) {
          const sUuid = s.uuid.toLowerCase();
          const matchService = KNOWN_BLE_SERVICES.find((k) => k.toLowerCase() === sUuid);
          if (matchService) {
            foundService = s.uuid;
            for (const c of s.characteristics) {
              const cUuid = c.uuid.toLowerCase();
              if (
                KNOWN_BLE_WRITE_CHARACTERISTICS.some((k) => k.toLowerCase() === cUuid) ||
                c.properties.write ||
                c.properties.writeWithoutResponse
              ) {
                foundChar = c.uuid;
                break;
              }
            }
            if (foundChar) break;
          }
        }

        // Fallback default
        if (!foundService) foundService = KNOWN_BLE_SERVICES[0];
        if (!foundChar) foundChar = KNOWN_BLE_WRITE_CHARACTERISTICS[0];

        const info: BleDeviceInfo = {
          id: device.deviceId,
          name: device.name || 'Milestone MHT-P29L',
          serviceUuid: foundService,
          characteristicUuid: foundChar,
        };

        this.cachedDevice = info;
        localStorage.setItem('smartpos_ble_printer_info', JSON.stringify(info));
        return info;
      } catch (err: any) {
        throw new Error(err?.message || 'فشل الاتصال بالطابعة عبر البلوتوث');
      }
    } else {
      // 2. Desktop Web (Windows / Mac) via Web Bluetooth API
      if (typeof (navigator as any).bluetooth === 'undefined') {
        throw new Error('متصفحك لا يدعم تقنية Web Bluetooth. يرجى استخدام Google Chrome أو Microsoft Edge.');
      }

      try {
        const navBt = (navigator as any).bluetooth;
        const device = await navBt.requestDevice({
          acceptAllDevices: true,
          optionalServices: KNOWN_BLE_SERVICES,
        });

        if (!device) {
          throw new Error('لم يتم تحديد أي طابعة');
        }

        const server = await device.gatt.connect();
        this.webBluetoothServer = server;

        let foundChar: any = null;
        let foundServiceUuid: string = KNOWN_BLE_SERVICES[0];

        for (const sUuid of KNOWN_BLE_SERVICES) {
          try {
            const service = await server.getPrimaryService(sUuid);
            if (service) {
              foundServiceUuid = sUuid;
              for (const cUuid of KNOWN_BLE_WRITE_CHARACTERISTICS) {
                try {
                  const char = await service.getCharacteristic(cUuid);
                  if (char) {
                    foundChar = char;
                    break;
                  }
                } catch {}
              }
              if (!foundChar) {
                // Try to get any write characteristic
                const chars = await service.getCharacteristics();
                foundChar = chars.find(
                  (c: any) => c.properties.write || c.properties.writeWithoutResponse
                );
              }
              if (foundChar) break;
            }
          } catch {}
        }

        this.webCharacteristic = foundChar;

        const info: BleDeviceInfo = {
          id: device.id,
          name: device.name || 'Milestone MHT-P29L',
          serviceUuid: foundServiceUuid,
          characteristicUuid: foundChar?.uuid || KNOWN_BLE_WRITE_CHARACTERISTICS[0],
        };

        this.cachedDevice = info;
        localStorage.setItem('smartpos_ble_printer_info', JSON.stringify(info));
        return info;
      } catch (webErr: any) {
        throw new Error(webErr?.message || 'فشل الاتصال عبر Web Bluetooth');
      }
    }
  }

  /**
   * Retrieves saved paired printer info from localStorage.
   */
  public static getSavedPrinter(): BleDeviceInfo | null {
    if (this.cachedDevice) return this.cachedDevice;
    try {
      const saved = localStorage.getItem('smartpos_ble_printer_info');
      if (saved) {
        this.cachedDevice = JSON.parse(saved);
        return this.cachedDevice;
      }
    } catch {}
    return null;
  }

  /**
   * Disconnects and unpairs the portable printer.
   */
  public static async disconnect(): Promise<void> {
    const isCapacitorNative =
      typeof (window as any).Capacitor !== 'undefined' &&
      Boolean((window as any).Capacitor?.isNativePlatform?.() ?? (window as any).Capacitor?.isNative);

    if (isCapacitorNative && this.cachedDevice?.id) {
      try {
        await BleClient.disconnect(this.cachedDevice.id);
      } catch {}
    } else if (this.webBluetoothServer) {
      try {
        this.webBluetoothServer.disconnect();
      } catch {}
      this.webBluetoothServer = null;
      this.webCharacteristic = null;
    }

    this.cachedDevice = null;
    localStorage.removeItem('smartpos_ble_printer_info');
  }

  /**
   * Sends raw ESC/POS byte data in small safe chunks (100 bytes)
   * to avoid buffer overflow on portable thermal printers.
   */
  public static async sendRawEscPos(bytes: Uint8Array): Promise<void> {
    await this.ensureInitialized();
    const info = this.getSavedPrinter();
    if (!info) {
      throw new Error('لم يتم ربط أي طابعة بلوتوث بعد. يرجى ربطها من شاشة الإعدادات.');
    }

    const isCapacitorNative =
      typeof (window as any).Capacitor !== 'undefined' &&
      Boolean((window as any).Capacitor?.isNativePlatform?.() ?? (window as any).Capacitor?.isNative);

    const sUuid = info.serviceUuid || KNOWN_BLE_SERVICES[0];
    const cUuid = info.characteristicUuid || KNOWN_BLE_WRITE_CHARACTERISTICS[0];
    const CHUNK_SIZE = 100;

    if (isCapacitorNative) {
      // Connect if not already connected
      try {
        await BleClient.connect(info.id);
      } catch {}

      for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
        const chunk = bytes.slice(i, i + CHUNK_SIZE);
        const dataView = numbersToDataView(Array.from(chunk));
        try {
          await BleClient.writeWithoutResponse(info.id, sUuid, cUuid, dataView);
        } catch {
          await BleClient.write(info.id, sUuid, cUuid, dataView);
        }
        // Small delay between chunks to let portable printer print head catch up
        if (i + CHUNK_SIZE < bytes.length) {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
    } else {
      // Desktop Web Bluetooth
      if (!this.webCharacteristic || !this.webBluetoothServer?.connected) {
        // Re-connect
        const navBt = (navigator as any).bluetooth;
        if (!navBt) throw new Error('Web Bluetooth غير مدعوم');
        const device = await navBt.requestDevice({
          acceptAllDevices: true,
          optionalServices: KNOWN_BLE_SERVICES,
        });
        const server = await device.gatt.connect();
        this.webBluetoothServer = server;
        const service = await server.getPrimaryService(sUuid);
        this.webCharacteristic = await service.getCharacteristic(cUuid);
      }

      for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
        const chunk = bytes.slice(i, i + CHUNK_SIZE);
        if (this.webCharacteristic.writeValueWithoutResponse) {
          await this.webCharacteristic.writeValueWithoutResponse(chunk);
        } else {
          await this.webCharacteristic.writeValue(chunk);
        }
        if (i + CHUNK_SIZE < bytes.length) {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
    }
  }

  /**
   * Converts a structured PdfDocumentMeta (or POS receipt) into an ESC/POS 1-bit monochrome
   * raster image. This guarantees:
   * 1. 100% Arabic text shaping and RTL connection (no flipped/isolated characters).
   * 2. Crisp logo, barcode, and total table.
   * 3. Instant printing on 80mm (576 dots) or 58mm (384 dots).
   */
  public static async printStructuredMeta(
    meta: PdfDocumentMeta,
    paperWidth: '58mm' | '80mm' = '80mm'
  ): Promise<void> {
    const targetDots = paperWidth === '58mm' ? 384 : 576;
    const logoImg = await loadLogoImage(meta.storeLogoUrl);

    // 1. Measure height on a scratch canvas
    const scratchCanvas = document.createElement('canvas');
    scratchCanvas.width = 1;
    scratchCanvas.height = 1;
    const scratchCtx = scratchCanvas.getContext('2d')!;
    const logicalWidth = paperWidth === '58mm' ? 280 : 380;
    const pad = paperWidth === '58mm' ? 10 : 16;

    const usedHeight = Math.max(
      320,
      Math.ceil(paintDocumentContentOnContext(scratchCtx, { ...meta, mode: '80mm' }, logicalWidth, pad, logoImg))
    );

    // 2. Render high-res crisp receipt canvas
    const scale = targetDots / logicalWidth;
    const totalHeight = Math.ceil((usedHeight + 10) * scale);

    const canvas = document.createElement('canvas');
    canvas.width = targetDots;
    canvas.height = totalHeight;
    const ctx = canvas.getContext('2d')!;

    // Fill white background
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, targetDots, totalHeight);

    // Draw scaled content
    ctx.save();
    ctx.scale(scale, scale);
    paintDocumentContentOnContext(ctx, { ...meta, mode: '80mm' }, logicalWidth, pad, logoImg);
    ctx.restore();

    // 3. Convert Canvas Image Data to ESC/POS Raster Bitmap (GS v 0)
    const imgData = ctx.getImageData(0, 0, targetDots, totalHeight);
    const escPosBytes = this.convertImageDataToEscPosRaster(imgData, targetDots, totalHeight);

    // 4. Send ESC/POS to portable printer!
    await this.sendRawEscPos(escPosBytes);
  }

  /**
   * Encodes canvas image data into an ESC/POS Monochrome Raster Command:
   * ESC @ (init) + GS v 0 0 xL xH yL yH + [raster bytes] + feed lines
   */
  private static convertImageDataToEscPosRaster(
    imgData: ImageData,
    width: number,
    height: number
  ): Uint8Array {
    const widthBytes = Math.ceil(width / 8);
    const rasterDataSize = widthBytes * height;
    const data = imgData.data;

    // Header:
    // ESC @ (0x1B, 0x40) - Init
    // GS v 0 m xL xH yL yH (0x1D, 0x76, 0x30, 0x00, xL, xH, yL, yH)
    // Footer:
    // Feed 4 lines (0x1B, 0x64, 0x04)
    const header = [
      0x1b,
      0x40, // Init printer
      0x1d,
      0x76,
      0x30,
      0x00, // GS v 0 0
      widthBytes % 256,
      Math.floor(widthBytes / 256), // xL, xH
      height % 256,
      Math.floor(height / 256), // yL, yH
    ];

    const footer = [
      0x1b,
      0x64,
      0x05, // Feed 5 lines for manual tear bar
    ];

    const result = new Uint8Array(header.length + rasterDataSize + footer.length);
    result.set(header, 0);

    let offset = header.length;

    for (let y = 0; y < height; y++) {
      for (let xByte = 0; xByte < widthBytes; xByte++) {
        let byteVal = 0;
        for (let b = 0; b < 8; b++) {
          const x = xByte * 8 + b;
          if (x < width) {
            const idx = (y * width + x) * 4;
            const r = data[idx];
            const g = data[idx + 1];
            const bl = data[idx + 2];
            const a = data[idx + 3];

            // Luminance thresholding (1 = Black dot, 0 = White)
            // Transparent pixels or light pixels are white (0)
            const lum = 0.299 * r + 0.587 * g + 0.114 * bl;
            if (a > 128 && lum < 165) {
              byteVal |= 1 << (7 - b);
            }
          }
        }
        result[offset++] = byteVal;
      }
    }

    result.set(footer, offset);
    return result;
  }

  /**
   * Prints an immediate test ticket to verify printer pairing and Arabic rendering.
   */
  public static async printTestReceipt(storeName = 'Smart POS Pro'): Promise<void> {
    const testMeta: PdfDocumentMeta = {
      title: 'وصل تجريبي - Test Print',
      docNumber: 'TEST-' + Math.floor(1000 + Math.random() * 9000),
      date: new Date().toLocaleString('ar-MA'),
      customerName: 'تجربة طابعة البلوتوث المحمولة',
      storeName: storeName,
      storePhone: '0600000000',
      storeAddress: 'SmartPOS Portable Bluetooth Test',
      currency: 'MAD',
      mode: '80mm',
      isRTL: true,
      lang: 'ar',
      items: [
        { name: 'طابعة حرارية محمولة Milestone MHT-P29L', quantity: 1, unitPrice: 0, total: 0 },
        { name: 'جاهزة للبيع المباشر والطباعة الفورية', quantity: 1, unitPrice: 0, total: 0 },
      ],
      subtotal: 0,
      total: 0,
      footerText: 'تم الاتصال والطباعة بنجاح بنسبة 100%!',
      showBarcode: true,
    };

    await this.printStructuredMeta(testMeta, '80mm');
  }
}
