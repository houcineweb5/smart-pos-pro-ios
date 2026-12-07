import { BleClient, ConnectionPriority, numbersToDataView } from '@capacitor-community/bluetooth-le';
import {
  PdfDocumentMeta,
  loadLogoImage,
  drawCode39BarcodeOnCanvas,
  formatCustomerDisplayName,
} from './printService';

// Known BLE Service and Characteristic UUIDs for Milestone MHT printers and standard POS BLE printers
export const KNOWN_BLE_SERVICES = [
  '0000ffe0-0000-1000-8000-00805f9b34fb', // Milestone / Standard Serial BLE
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // ISSC Microchip BLE (Milestone MHT-P29L alternate)
  '000018f0-0000-1000-8000-00805f9b34fb', // Standard POS Receipt Service
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Alternate POS BLE
  '0000ff00-0000-1000-8000-00805f9b34fb', // Generic Thermal Printer BLE
  '0000ae30-0000-1000-8000-00805f9b34fb', // Portable BLE Printer
  '0000fee7-0000-1000-8000-00805f9b34fb', // WeChat/Printer Serial BLE
  '0000fee0-0000-1000-8000-00805f9b34fb', // Alternate Serial BLE
  '0000fff0-0000-1000-8000-00805f9b34fb', // Generic POS FFF0 BLE
];

export const KNOWN_BLE_WRITE_CHARACTERISTICS = [
  '0000ffe1-0000-1000-8000-00805f9b34fb',
  '0000ffe2-0000-1000-8000-00805f9b34fb',
  '49535343-8841-43f4-a8d4-ecbe34729bb3',
  '49535343-1e4d-4bd9-ba61-23c647249616',
  '00002af1-0000-1000-8000-00805f9b34fb',
  'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f',
  '0000ff02-0000-1000-8000-00805f9b34fb',
  '0000ae01-0000-1000-8000-00805f9b34fb',
  '0000fff2-0000-1000-8000-00805f9b34fb',
];

const IGNORED_STANDARD_SERVICES = new Set(['1800', '1801', '180a', '180f']);

export interface BleDeviceInfo {
  id: string;
  name: string;
  serviceUuid?: string;
  characteristicUuid?: string;
  canWriteWithoutResponse?: boolean;
  canWrite?: boolean;
}

function isCapacitorNativePlatform(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    typeof (window as any).Capacitor !== 'undefined' &&
    Boolean((window as any).Capacitor?.isNativePlatform?.() ?? (window as any).Capacitor?.isNative)
  );
}

function normalizeUuidShort(uuid: string): string {
  const lower = (uuid || '').toLowerCase();
  const m = lower.match(/^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/);
  return m ? m[1] : lower;
}

function matchesUuid(a: string, b: string): boolean {
  const la = (a || '').toLowerCase();
  const lb = (b || '').toLowerCase();
  return la === lb || normalizeUuidShort(la) === normalizeUuidShort(lb);
}

export class BlePrinterService {
  private static cachedDevice: BleDeviceInfo | null = null;
  private static webBluetoothServer: any = null;
  private static webCharacteristic: any = null;
  private static isInitialized = false;
  private static connectedNativeDeviceId: string | null = null;

  /**
   * Checks whether the current platform supports BLE:
   * - iOS / Android native (via Capacitor BLE)
   * - Windows / Mac / Android Chrome (via Web Bluetooth)
   */
  public static isSupported(): boolean {
    if (typeof window === 'undefined') return false;
    if (isCapacitorNativePlatform()) return true;
    return typeof (navigator as any).bluetooth !== 'undefined';
  }

  /**
   * Initializes Capacitor BLE client if running on native mobile.
   * Passes androidNeverForLocation: true so Android 12+ does not fail on ACCESS_FINE_LOCATION (maxSdkVersion=30).
   */
  private static async ensureInitialized(): Promise<void> {
    if (!isCapacitorNativePlatform()) {
      this.isInitialized = true;
      return;
    }

    if (!this.isInitialized) {
      try {
        await BleClient.initialize({ androidNeverForLocation: true });
        this.isInitialized = true;
      } catch (e: any) {
        const msg = e?.message || '';
        if (msg.toLowerCase().includes('permission')) {
          throw new Error('يرجى السماح بصلاحية البلوتوث للتطبيق من إعدادات الهاتف ثم إعادة المحاولة.');
        }
        throw new Error(msg || 'تعذر تهيئة البلوتوث على الجهاز.');
      }
    }

    // Verify Bluetooth adapter is turned ON
    try {
      const enabled = await BleClient.isEnabled();
      if (!enabled) {
        const isAndroid = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
        if (isAndroid) {
          try {
            await BleClient.requestEnable();
          } catch {
            throw new Error('البلوتوث مغلق. يرجى تشغيل البلوتوث في الهاتف والمحاولة مجدداً.');
          }
        } else {
          throw new Error('البلوتوث مغلق. يرجى تشغيل البلوتوث من مركز التحكم أو الإعدادات.');
        }
      }
    } catch (err: any) {
      if (err?.message?.includes('البلوتوث')) throw err;
    }
  }

  private static selectBestServiceAndCharacteristic(services: any[]): {
    serviceUuid: string;
    characteristicUuid: string;
    canWriteWithoutResponse: boolean;
    canWrite: boolean;
  } {
    // 1. Prefer known printer services & characteristics
    for (const s of services || []) {
      if (KNOWN_BLE_SERVICES.some((k) => matchesUuid(k, s.uuid))) {
        const chars = s.characteristics || [];
        const knownChar = chars.find(
          (c: any) =>
            KNOWN_BLE_WRITE_CHARACTERISTICS.some((k) => matchesUuid(k, c.uuid)) &&
            (c.properties?.writeWithoutResponse || c.properties?.write)
        );
        const anyWritable =
          knownChar ||
          chars.find((c: any) => c.properties?.writeWithoutResponse || c.properties?.write);
        if (anyWritable) {
          return {
            serviceUuid: s.uuid,
            characteristicUuid: anyWritable.uuid,
            canWriteWithoutResponse: Boolean(anyWritable.properties?.writeWithoutResponse),
            canWrite: Boolean(anyWritable.properties?.write),
          };
        }
      }
    }

    // 2. Fallback: scan all non-standard services for any writable characteristic
    for (const s of services || []) {
      const short = normalizeUuidShort(s.uuid);
      if (IGNORED_STANDARD_SERVICES.has(short)) continue;
      const chars = s.characteristics || [];
      const writable =
        chars.find((c: any) => c.properties?.writeWithoutResponse) ||
        chars.find((c: any) => c.properties?.write);
      if (writable) {
        return {
          serviceUuid: s.uuid,
          characteristicUuid: writable.uuid,
          canWriteWithoutResponse: Boolean(writable.properties?.writeWithoutResponse),
          canWrite: Boolean(writable.properties?.write),
        };
      }
    }

    return {
      serviceUuid: KNOWN_BLE_SERVICES[0],
      characteristicUuid: KNOWN_BLE_WRITE_CHARACTERISTICS[0],
      canWriteWithoutResponse: true,
      canWrite: true,
    };
  }

  /**
   * Scans and pairs with a portable thermal printer (e.g. Milestone MHT-P29L).
   * Works on iOS, Android, Windows (Chrome/Edge), and Mac (Chrome/Edge).
   */
  public static async scanAndConnect(): Promise<BleDeviceInfo> {
    await this.ensureInitialized();

    if (isCapacitorNativePlatform()) {
      try {
        const device = await BleClient.requestDevice({
          optionalServices: KNOWN_BLE_SERVICES,
          displayMode: 'list',
        });

        if (!device || !device.deviceId) {
          throw new Error('لم يتم اختيار أي طابعة');
        }

        await BleClient.connect(
          device.deviceId,
          () => {
            this.connectedNativeDeviceId = null;
          },
          { skipDescriptorDiscovery: true }
        );
        this.connectedNativeDeviceId = device.deviceId;

        const services = await BleClient.getServices(device.deviceId);
        const resolved = this.selectBestServiceAndCharacteristic(services);

        const info: BleDeviceInfo = {
          id: device.deviceId,
          name: device.name || 'Bluetooth Thermal Printer',
          serviceUuid: resolved.serviceUuid,
          characteristicUuid: resolved.characteristicUuid,
          canWriteWithoutResponse: resolved.canWriteWithoutResponse,
          canWrite: resolved.canWrite,
        };

        this.cachedDevice = info;
        localStorage.setItem('smartpos_ble_printer_info', JSON.stringify(info));
        return info;
      } catch (err: any) {
        throw new Error(err?.message || 'فشل الاتصال بالطابعة عبر البلوتوث');
      }
    } else {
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
                  if (char && (char.properties.write || char.properties.writeWithoutResponse)) {
                    foundChar = char;
                    break;
                  }
                } catch {}
              }
              if (!foundChar) {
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
          name: device.name || 'Bluetooth Thermal Printer',
          serviceUuid: foundServiceUuid,
          characteristicUuid: foundChar?.uuid || KNOWN_BLE_WRITE_CHARACTERISTICS[0],
          canWriteWithoutResponse: Boolean(foundChar?.properties?.writeWithoutResponse ?? true),
          canWrite: Boolean(foundChar?.properties?.write ?? true),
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
    if (isCapacitorNativePlatform() && this.cachedDevice?.id) {
      try {
        await BleClient.disconnect(this.cachedDevice.id);
      } catch {}
      this.connectedNativeDeviceId = null;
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
   * Ensures a saved native iOS/Android printer is discovered in the current CoreBluetooth/GATT session,
   * connected, has its services resolved, and returns negotiated MTU chunk size.
   */
  private static async ensureNativeConnected(info: BleDeviceInfo): Promise<{
    deviceInfo: BleDeviceInfo;
    chunkSize: number;
  }> {
    let alreadyConnectedServices: any[] | null = null;
    if (this.connectedNativeDeviceId === info.id) {
      try {
        const s = await BleClient.getServices(info.id);
        if (s && s.length > 0) {
          alreadyConnectedServices = s;
        }
      } catch {
        this.connectedNativeDeviceId = null;
      }
    }

    if (!alreadyConnectedServices) {
      // 1. On iOS CoreBluetooth, retrievePeripherals must be called after app restart before connect()
      try {
        const known = await BleClient.getDevices([info.id]);
        if (!known || known.length === 0) {
          // Quick background scan to let iOS/Android discover the peripheral if not cached
          await new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
              if (!settled) {
                settled = true;
                BleClient.stopLEScan().catch(() => {});
                resolve();
              }
            };
            const timer = setTimeout(finish, 3000);
            BleClient.requestLEScan({ optionalServices: KNOWN_BLE_SERVICES }, (res) => {
              if (res?.device?.deviceId === info.id) {
                clearTimeout(timer);
                finish();
              }
            }).catch(() => {
              clearTimeout(timer);
              finish();
            });
          });
        }
      } catch {}

      // 2. Connect (skip descriptor discovery for speed & reliability)
      try {
        await BleClient.connect(
          info.id,
          () => {
            this.connectedNativeDeviceId = null;
          },
          { skipDescriptorDiscovery: true, timeout: 10000 }
        );
        this.connectedNativeDeviceId = info.id;
      } catch (connErr: any) {
        const msg = (connErr?.message || '').toLowerCase();
        if (!msg.includes('already connected')) {
          this.connectedNativeDeviceId = null;
          throw new Error(
            'تعذر الاتصال بطابعة البلوتوث. تأكد من تشغيل الطابعة وقربها من الهاتف أو أعد اقترانها.'
          );
        }
        this.connectedNativeDeviceId = info.id;
      }
    }

    // 3. Discover services & characteristics for this session (required on iOS after reconnect)
    let activeInfo = { ...info };
    try {
      const services = alreadyConnectedServices || (await BleClient.getServices(info.id));
      if (services && services.length > 0) {
        const resolved = this.selectBestServiceAndCharacteristic(services);
        activeInfo = {
          ...activeInfo,
          serviceUuid: resolved.serviceUuid,
          characteristicUuid: resolved.characteristicUuid,
          canWriteWithoutResponse: resolved.canWriteWithoutResponse,
          canWrite: resolved.canWrite,
        };
        this.cachedDevice = activeInfo;
        localStorage.setItem('smartpos_ble_printer_info', JSON.stringify(activeInfo));
      }
    } catch {}

    // 4. Boost Android connection priority & read negotiated MTU
    const isAndroid = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
    if (isAndroid) {
      await BleClient.requestConnectionPriority(info.id, ConnectionPriority.CONNECTION_PRIORITY_HIGH).catch(
        () => {}
      );
    }

    let mtu = 23;
    try {
      mtu = await BleClient.getMtu(info.id);
    } catch {}
    // Safe BLE payload per packet = MTU - 3 (min 20 bytes, capped at 180 bytes for thermal stability)
    const chunkSize = mtu > 23 ? Math.min(180, Math.max(20, mtu - 3)) : 20;

    return { deviceInfo: activeInfo, chunkSize };
  }

  /**
   * Writes a sequence of ESC/POS command buffers with flow control so the printer buffer never overflows.
   */
  private static async sendEscPosPackets(packets: Uint8Array[]): Promise<void> {
    await this.ensureInitialized();
    const saved = this.getSavedPrinter();
    if (!saved) {
      throw new Error('لم يتم ربط أي طابعة بلوتوث بعد. يرجى اختيار الطابعة للربط.');
    }

    if (isCapacitorNativePlatform()) {
      const { deviceInfo, chunkSize } = await this.ensureNativeConnected(saved);
      const sUuid = deviceInfo.serviceUuid || KNOWN_BLE_SERVICES[0];
      const cUuid = deviceInfo.characteristicUuid || KNOWN_BLE_WRITE_CHARACTERISTICS[0];
      const preferNoResp = deviceInfo.canWriteWithoutResponse !== false;
      const canWriteAck = deviceInfo.canWrite !== false;

      try {
        for (let pIdx = 0; pIdx < packets.length; pIdx++) {
          const pkt = packets[pIdx];
          for (let i = 0; i < pkt.length; i += chunkSize) {
            const chunk = pkt.slice(i, i + chunkSize);
            const dataView = numbersToDataView(Array.from(chunk));
            const isLastChunkOfPacket = i + chunkSize >= pkt.length;

            // Use ACK write on the final chunk of each band (if supported) to keep printer in sync
            if (isLastChunkOfPacket && canWriteAck) {
              try {
                await BleClient.write(deviceInfo.id, sUuid, cUuid, dataView);
              } catch {
                await BleClient.writeWithoutResponse(deviceInfo.id, sUuid, cUuid, dataView);
              }
            } else if (preferNoResp) {
              try {
                await BleClient.writeWithoutResponse(deviceInfo.id, sUuid, cUuid, dataView);
              } catch {
                await BleClient.write(deviceInfo.id, sUuid, cUuid, dataView);
              }
            } else {
              await BleClient.write(deviceInfo.id, sUuid, cUuid, dataView);
            }

            if (!isLastChunkOfPacket) {
              await new Promise((r) => setTimeout(r, chunkSize <= 24 ? 10 : 14));
            }
          }

          // Give the thermal print head a brief breath between bands
          if (pIdx < packets.length - 1) {
            await new Promise((r) => setTimeout(r, 28));
          }
        }
      } finally {
        const isAndroid = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
        if (isAndroid) {
          BleClient.requestConnectionPriority(
            deviceInfo.id,
            ConnectionPriority.CONNECTION_PRIORITY_BALANCED
          ).catch(() => {});
        }
      }
    } else {
      // Desktop / Chrome Web Bluetooth
      if (!this.webCharacteristic || !this.webBluetoothServer?.connected) {
        const navBt = (navigator as any).bluetooth;
        if (!navBt) throw new Error('Web Bluetooth غير مدعوم');
        const device = await navBt.requestDevice({
          acceptAllDevices: true,
          optionalServices: KNOWN_BLE_SERVICES,
        });
        const server = await device.gatt.connect();
        this.webBluetoothServer = server;
        const sUuid = saved.serviceUuid || KNOWN_BLE_SERVICES[0];
        const cUuid = saved.characteristicUuid || KNOWN_BLE_WRITE_CHARACTERISTICS[0];
        const service = await server.getPrimaryService(sUuid);
        this.webCharacteristic = await service.getCharacteristic(cUuid);
      }

      const webChunkSize = 100;
      for (let pIdx = 0; pIdx < packets.length; pIdx++) {
        const pkt = packets[pIdx];
        for (let i = 0; i < pkt.length; i += webChunkSize) {
          const chunk = pkt.slice(i, i + webChunkSize);
          if (this.webCharacteristic.writeValueWithoutResponse) {
            await this.webCharacteristic.writeValueWithoutResponse(chunk);
          } else {
            await this.webCharacteristic.writeValue(chunk);
          }
          if (i + webChunkSize < pkt.length) {
            await new Promise((r) => setTimeout(r, 18));
          }
        }
        if (pIdx < packets.length - 1) {
          await new Promise((r) => setTimeout(r, 45));
        }
      }
    }
  }

  /**
   * Sends raw ESC/POS byte data in safe MTU-sized chunks.
   */
  public static async sendRawEscPos(bytes: Uint8Array): Promise<void> {
    await this.sendEscPosPackets([bytes]);
  }

  /**
   * Renders a dedicated native 203-DPI (576 dots for 80mm, 384 dots for 58mm) high-contrast
   * thermal receipt canvas with zero fractional scaling, crisp solid lines, wrapped product names,
   * and sharp barcodes so Bluetooth thermal output is crystal-clear.
   */
  private static renderHighContrastThermalCanvas(
    meta: PdfDocumentMeta,
    paperWidth: '58mm' | '80mm',
    logoImg: HTMLImageElement | null
  ): { canvas: HTMLCanvasElement; logoRect: { x: number; y: number; w: number; h: number } | null } {
    const is58 = paperWidth === '58mm';
    const targetDots = is58 ? 384 : 576;
    const pad = is58 ? 10 : 18;
    const contentWidth = targetDots - pad * 2;
    const isRTL = meta.isRTL !== false;
    const startX = isRTL ? targetDots - pad : pad;
    const endX = isRTL ? pad : targetDots - pad;
    const startAlign: CanvasTextAlign = isRTL ? 'right' : 'left';
    const endAlign: CanvasTextAlign = isRTL ? 'left' : 'right';

    const fontText = `'Tajawal', 'Cairo', 'Tahoma', 'Arial', sans-serif`;
    const fontNum = `'Tahoma', 'Arial', sans-serif`;

    // Typography tuned directly for 203 DPI dots (no blurry fractional upscaling!)
    const szStore = is58 ? 26 : 34;
    const szMeta = is58 ? 16 : 21;
    const szSmall = is58 ? 15 : 19;
    const szItem = is58 ? 16 : 21;
    const szTotal = is58 ? 21 : 26;

    let logoRect: { x: number; y: number; w: number; h: number } | null = null;

    const wrapLines = (
      ctx: CanvasRenderingContext2D,
      text: string,
      maxW: number,
      fontSpec: string
    ): string[] => {
      const str = String(text ?? '').trim();
      if (!str) return [''];
      ctx.save();
      ctx.font = fontSpec;
      const words = str.split(/\s+/);
      const lines: string[] = [];
      let current = '';

      for (const word of words) {
        const candidate = current ? `${current} ${word}` : word;
        if (ctx.measureText(candidate).width <= maxW) {
          current = candidate;
        } else {
          if (current) lines.push(current);
          // Handle single overly long word
          if (ctx.measureText(word).width > maxW) {
            let chunk = '';
            for (const ch of word) {
              if (ctx.measureText(chunk + ch).width <= maxW) {
                chunk += ch;
              } else {
                if (chunk) lines.push(chunk);
                chunk = ch;
              }
            }
            current = chunk;
          } else {
            current = word;
          }
        }
      }
      if (current) lines.push(current);
      ctx.restore();
      return lines.length > 0 ? lines : [''];
    };

    const paintReceipt = (ctx: CanvasRenderingContext2D): number => {
      ctx.direction = isRTL ? 'rtl' : 'ltr';
      let y = pad;

      const drawText = (
        text: string,
        x: number,
        yPos: number,
        opts: {
          size: number;
          weight?: string;
          align?: CanvasTextAlign;
          isNumeric?: boolean;
        }
      ) => {
        ctx.save();
        ctx.direction = opts.isNumeric ? 'ltr' : isRTL ? 'rtl' : 'ltr';
        ctx.font = `${opts.weight || '800'} ${opts.size}px ${opts.isNumeric ? fontNum : fontText}`;
        ctx.fillStyle = '#000000';
        ctx.textAlign = opts.align || startAlign;
        ctx.textBaseline = 'top';
        ctx.fillText(String(text ?? ''), Math.round(x), Math.round(yPos));
        ctx.restore();
      };

      const drawSolidRule = (yPos: number, thickness = 2) => {
        ctx.fillStyle = '#000000';
        ctx.fillRect(pad, Math.round(yPos), contentWidth, thickness);
      };

      // 1. Logo (centered, dithered cleanly in raster converter)
      if (logoImg && meta.showLogo !== false) {
        try {
          const maxW = is58 ? 140 : 200;
          const maxH = is58 ? 58 : 78;
          let drawW = logoImg.naturalWidth || logoImg.width || maxW;
          let drawH = logoImg.naturalHeight || logoImg.height || maxH;
          const s = Math.min(maxW / drawW, maxH / drawH);
          drawW = Math.round(drawW * s);
          drawH = Math.round(drawH * s);
          const logoX = Math.round((targetDots - drawW) / 2);
          const logoY = Math.round(y);
          ctx.drawImage(logoImg, logoX, logoY, drawW, drawH);
          logoRect = { x: logoX, y: logoY, w: drawW, h: drawH };
          y += drawH + 10;
        } catch {}
      }

      // 2. Store Header
      const storeLines = wrapLines(
        ctx,
        meta.storeName || 'Smart POS',
        contentWidth,
        `900 ${szStore}px ${fontText}`
      );
      for (const line of storeLines) {
        drawText(line, targetDots / 2, y, { size: szStore, weight: '900', align: 'center' });
        y += szStore + 6;
      }

      if (meta.showAddress !== false && meta.storeAddress) {
        const addrLines = wrapLines(ctx, meta.storeAddress, contentWidth, `700 ${szSmall}px ${fontText}`);
        for (const line of addrLines) {
          drawText(line, targetDots / 2, y, { size: szSmall, weight: '700', align: 'center' });
          y += szSmall + 5;
        }
      }

      if (meta.showPhone !== false && meta.storePhone) {
        drawText(`${isRTL ? 'الهاتف:' : 'Tél:'} ${meta.storePhone}`, targetDots / 2, y, {
          size: szSmall,
          weight: '700',
          align: 'center',
        });
        y += szSmall + 6;
      }

      if (meta.showTaxNumber !== false && (meta.storeRegNumber || meta.storeTaxNumber)) {
        const taxLine = [
          meta.storeRegNumber ? `ICE: ${meta.storeRegNumber}` : '',
          meta.storeTaxNumber ? `RC: ${meta.storeTaxNumber}` : '',
        ]
          .filter(Boolean)
          .join(' | ');
        drawText(taxLine, targetDots / 2, y, {
          size: szSmall - 1,
          weight: '700',
          align: 'center',
          isNumeric: true,
        });
        y += szSmall + 5;
      }

      if (meta.title) {
        y += 4;
        const badgeText = meta.title;
        ctx.save();
        ctx.font = `900 ${szMeta}px ${fontText}`;
        const bw = Math.min(contentWidth, Math.ceil(ctx.measureText(badgeText).width) + 28);
        const bh = szMeta + 12;
        const bx = Math.round((targetDots - bw) / 2);
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = 2;
        ctx.strokeRect(bx, Math.round(y), bw, bh);
        ctx.restore();
        drawText(badgeText, targetDots / 2, y + 6, {
          size: szMeta,
          weight: '900',
          align: 'center',
        });
        y += bh + 6;
      }

      y += 6;
      drawSolidRule(y, 2);
      y += 10;

      // 3. Invoice Meta (Non-overlapping clean rows)
      drawText(`${meta.docNumberLabel || (isRTL ? 'رقم :' : 'N°:')} ${meta.docNumber || ''}`, startX, y, {
        size: szMeta,
        weight: '800',
        align: startAlign,
      });
      if (meta.date) {
        drawText(meta.date, endX, y + 2, {
          size: szSmall - 1,
          weight: '700',
          align: endAlign,
          isNumeric: true,
        });
      }
      y += szMeta + 8;

      const customerText = `${meta.partyLabel || (isRTL ? 'الزبون :' : 'Client :')} ${
        formatCustomerDisplayName(meta.customerName) || 'Client Divers'
      }`;
      const sellerText =
        meta.showCashier !== false ? `${isRTL ? 'البائع:' : 'Vendeur:'} ${meta.sellerName || 'admin'}` : '';

      const custLines = wrapLines(
        ctx,
        customerText,
        is58 || !sellerText ? contentWidth : contentWidth * 0.58,
        `800 ${szMeta}px ${fontText}`
      ).slice(0, 2);
      drawText(custLines[0], startX, y, { size: szMeta, weight: '800', align: startAlign });
      if (!is58 && sellerText) {
        drawText(sellerText, endX, y, { size: szSmall, weight: '800', align: endAlign });
      }
      y += szMeta + 7;
      for (let ci = 1; ci < custLines.length; ci++) {
        drawText(custLines[ci], startX, y, { size: szMeta, weight: '800', align: startAlign });
        y += szMeta + 6;
      }
      if (is58 && sellerText) {
        drawText(sellerText, startX, y, { size: szSmall, weight: '700', align: startAlign });
        y += szSmall + 6;
      }

      drawSolidRule(y, 2);
      y += 10;

      // 4. Items Table Header
      const colItemX = startX;
      const colQtyX = isRTL ? targetDots - pad - contentWidth * 0.49 : pad + contentWidth * 0.49;
      const colPriceX = isRTL ? targetDots - pad - contentWidth * 0.72 : pad + contentWidth * 0.72;
      const colTotalX = endX;
      const itemColMaxW = contentWidth * 0.43;

      drawText(isRTL ? 'المنتج' : 'Article', colItemX, y, { size: szItem, weight: '900', align: startAlign });
      drawText(isRTL ? 'العدد' : 'Qté', colQtyX, y, { size: szItem, weight: '900', align: 'center' });
      drawText(isRTL ? 'السعر' : 'Prix', colPriceX, y, { size: szItem, weight: '900', align: 'center' });
      drawText(isRTL ? 'المجموع' : 'Total', colTotalX, y, { size: szItem, weight: '900', align: endAlign });
      y += szItem + 8;
      drawSolidRule(y, 3);
      y += 10;

      // 5. Items with Multi-line Wrapping (no squished Arabic names!)
      for (const item of meta.items || []) {
        const itemLabel =
          item.discount && item.discount > 0 ? `${item.name} (-${item.discount}%)` : item.name;
        const lines = wrapLines(ctx, itemLabel, itemColMaxW, `800 ${szItem}px ${fontText}`).slice(0, 3);

        drawText(lines[0], colItemX, y, { size: szItem, weight: '800', align: startAlign });
        drawText(String(item.quantity), colQtyX, y, {
          size: szItem,
          weight: '800',
          align: 'center',
          isNumeric: true,
        });
        drawText(Number(item.unitPrice || 0).toFixed(2), colPriceX, y, {
          size: szItem,
          weight: '800',
          align: 'center',
          isNumeric: true,
        });
        drawText(Number(item.total || 0).toFixed(2), colTotalX, y, {
          size: szItem,
          weight: '900',
          align: endAlign,
          isNumeric: true,
        });
        y += szItem + 7;

        for (let li = 1; li < lines.length; li++) {
          drawText(lines[li], colItemX, y, { size: szItem, weight: '800', align: startAlign });
          y += szItem + 6;
        }
        y += 4;
      }

      y += 4;
      drawSolidRule(y, 2);
      y += 10;

      // 6. Totals Summary
      const drawMetaRow = (label: string, val: string) => {
        drawText(label, startX, y, { size: szMeta, weight: '800', align: startAlign });
        drawText(val, endX, y, { size: szMeta, weight: '900', align: endAlign, isNumeric: true });
        y += szMeta + 8;
      };

      drawMetaRow(
        isRTL ? 'المجموع:' : 'Sous-total:',
        `${Number(meta.subtotal || 0).toFixed(2)} ${meta.currency}`
      );
      if (meta.discount && meta.discount > 0) {
        drawMetaRow(
          isRTL ? 'الخصم:' : 'Remise:',
          `-${Number(meta.discount).toFixed(2)} ${meta.currency}`
        );
      }
      if (meta.tax && meta.tax > 0) {
        const tr =
          meta.taxRate !== undefined && Number(meta.taxRate) > 0
            ? Number(meta.taxRate)
            : (meta.subtotal || 0) - (meta.discount || 0) > 0
            ? Math.round((meta.tax / ((meta.subtotal || 0) - (meta.discount || 0))) * 100)
            : 0;
        const taxLabel =
          tr > 0 ? (isRTL ? `الضريبة (${tr}%):` : `TVA (${tr}%):`) : isRTL ? 'الضريبة (%):' : 'TVA (%):';
        drawMetaRow(taxLabel, `+${Number(meta.tax).toFixed(2)} ${meta.currency}`);
      }

      const prevBal = !meta.hidePaymentDetails ? Number(meta.previousBalance || 0) : 0;
      if (prevBal > 0) {
        drawMetaRow(
          isRTL ? 'مجموع الفاتورة الحالي:' : 'Total Facture:',
          `${Number(meta.total || 0).toFixed(2)} ${meta.currency}`
        );
        drawMetaRow(
          isRTL ? 'كريدي قديم / مبلغ سابق:' : 'Ancien Crédit:',
          `+${prevBal.toFixed(2)} ${meta.currency}`
        );
      }

      const displayedGrandTotal = Number(meta.total || 0) + (prevBal > 0 ? prevBal : 0);

      // Bold 3px Bordered Total Box
      y += 4;
      const boxH = szTotal + 22;
      ctx.save();
      ctx.strokeStyle = '#000000';
      ctx.lineWidth = 3;
      ctx.strokeRect(pad, Math.round(y), contentWidth, boxH);
      ctx.restore();

      drawText(
        prevBal > 0
          ? isRTL
            ? 'المجموع الكلي:'
            : 'TOTAL GÉNÉRAL:'
          : isRTL
          ? 'المجموع الإجمالي:'
          : 'TOTAL:',
        isRTL ? startX - 10 : startX + 10,
        y + 10,
        { size: is58 ? 17 : 20, weight: '900', align: startAlign }
      );
      drawText(
        `${displayedGrandTotal.toFixed(2)} ${meta.currency}`,
        isRTL ? endX + 10 : endX - 10,
        y + 9,
        { size: szTotal, weight: '900', align: endAlign, isNumeric: true }
      );
      y += boxH + 12;

      drawText(`${isRTL ? 'عدد المنتجات:' : 'Articles:'} ${(meta.items || []).length}`, targetDots / 2, y, {
        size: szMeta,
        weight: '800',
        align: 'center',
      });
      y += szMeta + 8;

      if (!meta.hidePaymentDetails && meta.showDebt !== false && meta.remainingDebt && meta.remainingDebt > 0) {
        drawMetaRow(
          isRTL ? 'المتبقي:' : 'Reste:',
          `${Number(meta.remainingDebt).toFixed(2)} ${meta.currency}`
        );
      }

      // 7. Crisp Code-39 Barcode
      if (meta.showBarcode !== false && meta.docNumber) {
        y += 6;
        y += drawCode39BarcodeOnCanvas(
          ctx,
          meta.docNumber || 'INV',
          targetDots / 2,
          y,
          is58 ? 44 : 56,
          is58 ? 1.05 : 1.45
        );
      }

      y += 8;
      drawSolidRule(y, 2);
      y += 12;

      const footerLines = wrapLines(
        ctx,
        meta.footerText || (isRTL ? 'شكراً لتعاملكم معنا ومرحباً بكم في أي وقت!' : 'Thank you for your business!'),
        contentWidth,
        `800 ${szSmall}px ${fontText}`
      );
      for (const fl of footerLines) {
        drawText(fl, targetDots / 2, y, { size: szSmall, weight: '800', align: 'center' });
        y += szSmall + 6;
      }

      return Math.ceil(y + pad);
    };

    // Pass 1: Measure exact height
    const scratch = document.createElement('canvas');
    scratch.width = targetDots;
    scratch.height = 1;
    const scratchCtx = scratch.getContext('2d')!;
    const totalHeight = Math.max(240, paintReceipt(scratchCtx));

    // Pass 2: Render crisp 1:1 at exact native thermal dot resolution
    logoRect = null;
    const canvas = document.createElement('canvas');
    canvas.width = targetDots;
    canvas.height = totalHeight;
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, targetDots, totalHeight);
    paintReceipt(ctx);

    return { canvas, logoRect };
  }

  /**
   * Converts a structured PdfDocumentMeta (or POS receipt) into banded ESC/POS 1-bit monochrome
   * raster images and streams them reliably to the thermal printer.
   */
  public static async printStructuredMeta(
    meta: PdfDocumentMeta,
    paperWidth: '58mm' | '80mm' = '80mm'
  ): Promise<void> {
    if (typeof document !== 'undefined' && (document as any).fonts?.ready) {
      await (document as any).fonts.ready.catch(() => {});
    }
    const logoImg = await loadLogoImage(meta.storeLogoUrl);
    const { canvas, logoRect } = this.renderHighContrastThermalCanvas(meta, paperWidth, logoImg);
    const imgData = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const packets = this.convertImageDataToEscPosBands(imgData, canvas.width, canvas.height, logoRect);
    await this.sendEscPosPackets(packets);
  }

  /**
   * Encodes canvas image data into small banded ESC/POS Monochrome Raster Commands:
   * - Packet 0: ESC @ (init)
   * - Band packets (24 dot-rows each, ~1.7KB for 80mm so BLE/UART buffers never overflow): GS v 0 0 xL xH yL yH + [raster bytes]
   * - Final packet: ESC d 5 (feed 5 lines for tear bar)
   */
  private static convertImageDataToEscPosBands(
    imgData: ImageData,
    width: number,
    height: number,
    logoRect: { x: number; y: number; w: number; h: number } | null = null
  ): Uint8Array[] {
    const widthBytes = Math.ceil(width / 8);
    const data = imgData.data;

    // Build 1-bit monochrome pixel array (1 = black dot, 0 = white)
    // Use Floyd-Steinberg dithering ONLY inside logoRect so logos stay detailed while text remains razor sharp
    const mono = new Uint8Array(width * height);
    const grayBuf = logoRect ? new Float32Array(logoRect.w * logoRect.h) : null;
    if (logoRect && grayBuf) {
      for (let ly = 0; ly < logoRect.h; ly++) {
        const y = logoRect.y + ly;
        if (y < 0 || y >= height) continue;
        for (let lx = 0; lx < logoRect.w; lx++) {
          const x = logoRect.x + lx;
          if (x < 0 || x >= width) continue;
          const idx = (y * width + x) * 4;
          const a = data[idx + 3] / 255;
          const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
          // Composite over white background
          grayBuf[ly * logoRect.w + lx] = lum * a + 255 * (1 - a);
        }
      }
      for (let ly = 0; ly < logoRect.h; ly++) {
        for (let lx = 0; lx < logoRect.w; lx++) {
          const gi = ly * logoRect.w + lx;
          const oldVal = grayBuf[gi];
          const newVal = oldVal < 145 ? 0 : 255;
          const err = oldVal - newVal;
          const x = logoRect.x + lx;
          const y = logoRect.y + ly;
          if (y >= 0 && y < height && x >= 0 && x < width && newVal === 0) {
            mono[y * width + x] = 1;
          }
          if (lx + 1 < logoRect.w) grayBuf[gi + 1] += (err * 7) / 16;
          if (ly + 1 < logoRect.h) {
            if (lx > 0) grayBuf[gi + logoRect.w - 1] += (err * 3) / 16;
            grayBuf[gi + logoRect.w] += (err * 5) / 16;
            if (lx + 1 < logoRect.w) grayBuf[gi + logoRect.w + 1] += (err * 1) / 16;
          }
        }
      }
    }

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (
          logoRect &&
          x >= logoRect.x &&
          x < logoRect.x + logoRect.w &&
          y >= logoRect.y &&
          y < logoRect.y + logoRect.h
        ) {
          continue;
        }
        const idx = (y * width + x) * 4;
        const a = data[idx + 3];
        const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
        if (a > 110 && lum < 195) {
          mono[y * width + x] = 1;
        }
      }
    }

    // Trim trailing completely blank white rows at the bottom to avoid wasting paper
    let effectiveHeight = height;
    while (effectiveHeight > 40) {
      const y = effectiveHeight - 1;
      let rowHasDot = false;
      for (let x = 0; x < width; x++) {
        if (mono[y * width + x] === 1) {
          rowHasDot = true;
          break;
        }
      }
      if (rowHasDot) break;
      effectiveHeight--;
    }
    effectiveHeight = Math.min(height, effectiveHeight + 12);

    const packets: Uint8Array[] = [];
    // Initialize printer once
    packets.push(new Uint8Array([0x1b, 0x40]));

    const BAND_HEIGHT = 24;
    for (let startY = 0; startY < effectiveHeight; startY += BAND_HEIGHT) {
      const bandRows = Math.min(BAND_HEIGHT, effectiveHeight - startY);
      const header = [
        0x1d,
        0x76,
        0x30,
        0x00, // GS v 0 0 (normal density)
        widthBytes % 256,
        Math.floor(widthBytes / 256),
        bandRows % 256,
        Math.floor(bandRows / 256),
      ];
      const bandBuf = new Uint8Array(header.length + widthBytes * bandRows);
      bandBuf.set(header, 0);

      let offset = header.length;
      for (let row = 0; row < bandRows; row++) {
        const y = startY + row;
        for (let xByte = 0; xByte < widthBytes; xByte++) {
          let byteVal = 0;
          for (let b = 0; b < 8; b++) {
            const x = xByte * 8 + b;
            if (x < width && mono[y * width + x] === 1) {
              byteVal |= 1 << (7 - b);
            }
          }
          bandBuf[offset++] = byteVal;
        }
      }
      packets.push(bandBuf);
    }

    // Feed 5 lines for tear bar
    packets.push(new Uint8Array([0x1b, 0x64, 0x05]));
    return packets;
  }

  /**
   * Prints an immediate test ticket to verify printer pairing and Arabic rendering.
   */
  public static async printTestReceipt(
    storeName = 'Smart POS Pro',
    paperWidth: '58mm' | '80mm' = '80mm'
  ): Promise<void> {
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

    await this.printStructuredMeta(testMeta, paperWidth);
  }
}
