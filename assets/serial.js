/*
 * Kết nối mạch ESP32 qua Web Serial (Edge/Chrome) và chế độ giả lập để thử giao diện.
 * Mỗi dòng nhận được gửi qua onLine(text); trạng thái qua onStatus(kind, detail).
 */
(function (root) {
  "use strict";

  const BAUD_RATE = 115200;
  // Chip USB-serial hay gặp trên mạch ESP32: CH340 (WCH), CP210x (Silicon Labs), FTDI.
  const USB_FILTERS = [{ usbVendorId: 0x1a86 }, { usbVendorId: 0x10c4 }, { usbVendorId: 0x0403 }];
  const DEMO_INTERVAL_MS = 1000;
  const DEMO_SAMPLE_MS = 15000;
  const DEMO_SAMPLES_PPM = [3.2, 7.8, 12.5, 18.9, 0];

  function isSupported() {
    return typeof navigator !== "undefined" && "serial" in navigator;
  }

  function describeError(error) {
    if (error && error.name === "NotFoundError") {
      return "Chưa chọn cổng nào";
    }
    if (error && error.name === "InvalidStateError") {
      return "Cổng đang được chương trình khác mở";
    }
    if (error && error.name === "NetworkError") {
      return "Không mở được cổng — rút ra cắm lại hoặc tắt chương trình khác đang dùng cổng";
    }
    return error && error.message ? error.message : "Lỗi không rõ";
  }

  function createSerialSource({ onLine, onStatus }) {
    let port = null;
    let reader = null;
    let isClosing = false;

    async function readLoop() {
      const decoder = new TextDecoder();
      let buffer = "";
      while (port && port.readable && !isClosing) {
        reader = port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) {
              break;
            }
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop();
            lines.forEach((line) => onLine(line));
          }
        } catch (error) {
          // Lỗi nhẹ (nhiễu, tràn bộ đệm) thì port.readable vẫn còn và vòng lặp đọc tiếp;
          // lỗi nặng (rút mạch) thì port.readable thành null và readLoop kết thúc.
          if (!isClosing) {
            onStatus("warning", describeError(error));
          }
        } finally {
          reader.releaseLock();
          reader = null;
        }
      }
    }

    async function open(selected) {
      port = selected;
      isClosing = false;
      try {
        await port.open({ baudRate: BAUD_RATE });
        // Giữ DTR/RTS thấp để không reset ESP32 hoặc giữ nó ở chế độ nạp.
        await port.setSignals({ dataTerminalReady: false, requestToSend: false });
      } catch (error) {
        port = null;
        onStatus("error", describeError(error));
        return false;
      }
      onStatus("connected", "");
      readLoop().then(() => {
        if (!isClosing) {
          onStatus("lost", "Mạch đã ngắt");
        }
      });
      return true;
    }

    async function close() {
      isClosing = true;
      try {
        if (reader) {
          await reader.cancel();
        }
        if (port) {
          await port.close();
        }
      } catch (error) {
        onStatus("error", describeError(error));
      }
      port = null;
    }

    /** Mở hộp chọn cổng. showAll = true để hiện cả cổng không phải chip USB quen. */
    async function connect(showAll) {
      if (!isSupported()) {
        onStatus("unsupported", "");
        return false;
      }
      await close();
      try {
        const selected = await navigator.serial.requestPort(showAll ? {} : { filters: USB_FILTERS });
        return open(selected);
      } catch (error) {
        onStatus("idle", describeError(error));
        return false;
      }
    }

    /** Tự nối lại cổng đã được cho phép từ lần trước (không cần bấm chọn lại). */
    async function autoConnect() {
      if (!isSupported()) {
        onStatus("unsupported", "");
        return false;
      }
      const ports = await navigator.serial.getPorts();
      if (ports.length === 0) {
        onStatus("idle", "");
        return false;
      }
      return open(ports[0]);
    }

    if (isSupported()) {
      navigator.serial.addEventListener("connect", () => {
        if (!port) {
          autoConnect();
        }
      });
      navigator.serial.addEventListener("disconnect", (event) => {
        if (port && event.target === port) {
          port = null;
          onStatus("lost", "Mạch đã bị rút ra");
        }
      });
    }

    async function send(text) {
      if (!port || !port.writable) {
        return false;
      }
      const writer = port.writable.getWriter();
      try {
        await writer.write(new TextEncoder().encode(text));
      } finally {
        writer.releaseLock();
      }
      return true;
    }

    return Object.freeze({ connect, autoConnect, close, send, isDemo: false });
  }

  /** Nguồn giả lập: đổi mẫu nước mỗi 15 giây, có nhiễu nhỏ và giai đoạn chưa ổn định. */
  function createDemoSource({ onLine, onStatus }) {
    let timer = null;

    function lineAt(elapsedMs) {
      const index = Math.floor(elapsedMs / DEMO_SAMPLE_MS) % DEMO_SAMPLES_PPM.length;
      const target = DEMO_SAMPLES_PPM[index];
      const sinceChange = elapsedMs % DEMO_SAMPLE_MS;
      const settling = Math.max(0, 1 - sinceChange / 3000);
      const ppm = Math.max(0, target * 1.08 + 0.15 + (Math.random() - 0.5) * (0.08 + settling * 3));
      if (target === 0) {
        return "tds_signal_mv=3135 tds_ppm=0.00 v_a=3134 v_b=3136 range=open cal=user k=1.0000 curve=v1 id=DEMO01";
      }
      const mv = 3300 / (1 + ppm / 11.1);
      return `tds_signal_mv=${mv.toFixed(0)} tds_ppm=${ppm.toFixed(2)} v_a=${(mv + 20).toFixed(0)} ` +
        `v_b=${(mv - 20).toFixed(0)} range=direct cal=user k=1.0000 curve=v1 id=DEMO01`;
    }

    async function connect() {
      const startedAt = Date.now();
      clearInterval(timer);
      onStatus("connected", "Giả lập");
      timer = setInterval(() => onLine(lineAt(Date.now() - startedAt)), DEMO_INTERVAL_MS);
      return true;
    }

    async function close() {
      clearInterval(timer);
      timer = null;
    }

    return Object.freeze({ connect, autoConnect: connect, close, isDemo: true });
  }

  root.TdsSerial = Object.freeze({ isSupported, createSerialSource, createDemoSource });
})(window);
