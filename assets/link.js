/*
 * Kết nối mạch qua Bluetooth LE hoặc Wi-Fi (ESP32 phát mạng TDS-xxxxxx).
 * Cùng hợp đồng với cổng USB: onLine(text), onStatus(kind, detail), send(text).
 */
(function (root) {
  "use strict";

  const SERVICE_UUID = "8c100001-7b3e-4a1d-9f62-01d5c8a4e210";
  const TX_UUID = "8c100002-7b3e-4a1d-9f62-01d5c8a4e210";
  const RX_UUID = "8c100003-7b3e-4a1d-9f62-01d5c8a4e210";
  const BOARD_ORIGIN = "http://192.168.4.1";
  const WIFI_POLL_MS = 1000;

  function describeBleError(error) {
    if (error && error.name === "NotFoundError") {
      return "Chưa chọn mạch Bluetooth";
    }
    if (error && error.name === "SecurityError") {
      return "Trình duyệt chặn Bluetooth";
    }
    return error && error.message ? error.message : "Không kết nối được Bluetooth";
  }

  function createBluetoothSource({ onLine, onStatus }) {
    let device = null;
    let rx = null;
    let buffer = "";
    let isClosing = false;

    function onNotification(event) {
      buffer += new TextDecoder().decode(event.target.value);
      const lines = buffer.split("\n");
      buffer = lines.pop();
      lines.forEach((line) => onLine(line));
    }

    function onDisconnected() {
      rx = null;
      if (!isClosing) {
        onStatus("lost", "Mạch đã ngắt Bluetooth");
      }
    }

    async function close() {
      isClosing = true;
      if (device) {
        device.removeEventListener("gattserverdisconnected", onDisconnected);
      }
      if (device && device.gatt && device.gatt.connected) {
        device.gatt.disconnect();
      }
      device = null;
      rx = null;
      buffer = "";
      isClosing = false;
    }

    async function connect() {
      if (!root.navigator || !root.navigator.bluetooth) {
        onStatus("unsupported", "Trình duyệt không có Bluetooth");
        return false;
      }
      await close();
      try {
        device = await root.navigator.bluetooth.requestDevice({
          filters: [{ services: [SERVICE_UUID] }],
        });
        device.addEventListener("gattserverdisconnected", onDisconnected);
        const server = await device.gatt.connect();
        const service = await server.getPrimaryService(SERVICE_UUID);
        const tx = await service.getCharacteristic(TX_UUID);
        rx = await service.getCharacteristic(RX_UUID);
        await tx.startNotifications();
        tx.addEventListener("characteristicvaluechanged", onNotification);
      } catch (error) {
        await close();
        onStatus("error", describeBleError(error));
        return false;
      }
      onStatus("connected", "Bluetooth");
      return true;
    }

    async function send(text) {
      if (!rx) {
        return false;
      }
      await rx.writeValue(new TextEncoder().encode(text));
      return true;
    }

    return Object.freeze({
      connect,
      autoConnect: async () => false,
      close,
      send,
      isDemo: false,
    });
  }

  function createWifiSource({ onLine, onStatus }) {
    let timer = null;
    let closed = false;

    function stopPoll() {
      clearInterval(timer);
      timer = null;
    }

    async function close() {
      closed = true;
      stopPoll();
    }

    async function poll() {
      const response = await fetch(`${BOARD_ORIGIN}/reading`, { cache: "no-store" });
      if (!response.ok) {
        throw new Error("Mạch không trả số đo");
      }
      onLine(await response.text());
    }

    function startPoll() {
      stopPoll();
      timer = setInterval(() => {
        poll().catch(() => {
          if (!closed) {
            stopPoll();
            onStatus("lost", "Mất Wi-Fi tới mạch");
          }
        });
      }, WIFI_POLL_MS);
    }

    async function connect() {
      closed = false;
      try {
        await poll();
      } catch (error) {
        onStatus("error", "Không vào được mạch. Nối Wi-Fi TDS-… mật khẩu tds-karofi rồi bấm lại");
        return false;
      }
      onStatus("connected", "Wi-Fi");
      startPoll();
      return true;
    }

    async function send(text) {
      const response = await fetch(`${BOARD_ORIGIN}/cmd`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: text,
      });
      if (!response.ok) {
        return false;
      }
      const reply = (await response.text()).trim();
      if (reply) {
        onLine(reply);
      }
      return true;
    }

    async function pullLog() {
      stopPoll();
      try {
        const response = await fetch(`${BOARD_ORIGIN}/log`, { cache: "no-store" });
        if (!response.ok) {
          throw new Error("log");
        }
        return await response.text();
      } finally {
        if (!closed) {
          startPoll();
        }
      }
    }

    return Object.freeze({
      connect,
      autoConnect: async () => false,
      close,
      send,
      pullLog,
      isDemo: false,
    });
  }

  root.TdsLink = Object.freeze({ createBluetoothSource, createWifiSource });
})(window);
