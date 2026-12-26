// Direct ESP32 USB flashing via Web Serial API + esptool-js
// Loads esptool-js@0.4.5 ESM bundle from CDN with fallback.

async function loadEsptool() {
  const candidates = [
    "https://unpkg.com/esptool-js@0.4.5/bundle.js",
    "https://cdn.jsdelivr.net/npm/esptool-js@0.4.5/bundle.js",
  ];
  let lastErr;
  for (const url of candidates) {
    try {
      const mod = await import(url);
      if (mod.ESPLoader && mod.Transport) return mod;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error("Could not load esptool-js (check internet connection). " + (lastErr?.message || ""));
}

async function fileToBinaryString(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let str = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    str += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return str;
}

export async function flashCustomBin({ file, offset = 0, baudrate = 115200, eraseAll = false, onLog, onProgress }) {
  if (!("serial" in navigator)) {
    throw new Error("Web Serial API not supported. Use desktop Google Chrome or Microsoft Edge.");
  }
  if (!file) throw new Error("Select a .bin firmware file first.");

  onLog("Loading esptool-js...");
  const { ESPLoader, Transport } = await loadEsptool();

  onLog("Select your ESP32 USB serial port in the browser dialog...");
  const port = await navigator.serial.requestPort();
  const transport = new Transport(port, true);

  const terminal = {
    clean: () => {},
    writeLine: (data) => onLog(data),
    write: (data) => {
      if (data && data.trim()) onLog(data.replace(/\r/g, ""));
    },
  };

  try {
    onProgress("Connecting to ESP32 bootloader...", 8);
    const loader = new ESPLoader({
      transport,
      baudrate: Number(baudrate),
      terminal,
    });
    const chip = await loader.main();
    onLog(`Connected to: ${chip}`);

    onProgress(`Reading ${file.name}...`, 18);
    const data = await fileToBinaryString(file);
    onLog(`Flashing ${file.name} (${file.size} bytes) at 0x${Number(offset).toString(16)}...`);

    onProgress("Flashing firmware over USB...", 25);
    await loader.writeFlash({
      fileArray: [{ data, address: Number(offset) }],
      flashSize: "keep",
      flashMode: "keep",
      flashFreq: "keep",
      eraseAll,
      compress: true,
      reportProgress: (_idx, written, total) => {
        const frac = total > 0 ? written / total : 0;
        const pct = 25 + Math.round(frac * 72);
        onProgress(`Writing... ${Math.round(frac * 100)}%`, pct);
      },
    });

    onProgress("Resetting ESP32...", 99);
    if (typeof loader.after === "function") {
      await loader.after("hard_reset");
    } else if (typeof loader.hardReset === "function") {
      await loader.hardReset();
    } else {
      await transport.setDTR(false);
      await transport.setRTS(true);
      await new Promise((r) => setTimeout(r, 120));
      await transport.setRTS(false);
    }
    onProgress("Flash complete!", 100);
    onLog("Done! ESP32 is rebooting with your firmware.");
  } finally {
    try { await transport.disconnect(); } catch (_) {}
    try { if (port && (port.readable || port.writable)) await port.close(); } catch (_) {}
  }
}
