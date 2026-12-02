# Home Network Scanner

A Windows desktop app that shows who is on your home network right now: every device, how it is connected, what is new and what has changed since the last time you looked.

It is built with Tauri 2: a Rust core that talks to Windows, and an Angular interface on top of it.

![The dashboard: header, summary cards and the topology of a home with two networks](screenshots/dashboard.png)

## What it does

- **Finds the devices.** It scans the subnet this PC is on and lists every device that answers, with its IP address, hardware address and maker. The maker comes from the public IEEE registry of hardware address prefixes.
- **Draws the network.** A topology tree shows the internet line, the routers and the devices behind each of them. A home with two layers, an internet provider's router with a mesh router behind it, is drawn as two networks.
- **Tells you what is new.** A device the app has not seen before is marked NEW until you trust it. A summary card lists what joined and what left since the last session.
- **Remembers devices.** You can give a device a name and a type. Devices that were seen in the last 30 days but are not online now stay in the table as offline rows.
- **Acts on a device.** Ping any device, or wake a sleeping one with Wake-on-LAN.
- **Knows where it is.** The app recognises a home network by its router's hardware address. On a network it does not know it asks where you are. If you answer "Outside", it shows who is on that network once and saves nothing.
- **Measures the line.** The header shows the public IP address and, on request, a download and upload speed test.
- **Can be locked.** An optional lock asks Windows to confirm it is you (fingerprint, face or PIN) before the app shows anything. The app never sees or stores the credential.

![The device table: names, makers, addresses, state and the actions of each row](screenshots/devices.png)

## How it works

The app has three layers, and each one knows only the layer below it.

| Layer | Where | What it does |
|---|---|---|
| Windows calls | `dev/src-tauri/src` (`adapter`, `neighbors`, `sweep`, `ping`, `probe`, `wol`, `network`, `lock`) | Reads the network adapters and the neighbor table, sends the probes, asks Windows for the user confirmation. No decisions are made here. |
| Core | `dev/src-tauri/src` (`scan`, `link`, `store`, `changes`, `routers`, `commands`) | Decides where the PC is, merges the networks, compares a scan with what is stored, and answers the commands the interface calls. Plain Rust, tested without Windows. |
| Interface | `dev/src/app` | An Angular app (signals, no zone) that calls the core and draws the header, the cards, the topology and the table. |

A scan goes like this:

1. Read the adapters that have an IPv4 address and a gateway, and find the gateway's hardware address.
2. Decide the place: a known home router means home, anything else is asked about.
3. Send one tiny datagram to every address of the subnet, so that Windows resolves each one.
4. Read the neighbor table Windows now holds: one row per device that answered.
5. Look up each maker, compare with the stored devices, and store the result.

Scans repeat every 60 seconds while the app is open at home.

## Privacy

- Everything stays on the PC. The devices are stored in a local SQLite file in the user's application data folder.
- There is no account, no telemetry and no update check.
- The app makes two kinds of outgoing requests: one to `api.ipify.org` to read the public IP address, and, only when you press "Run test", a speed test against `speed.cloudflare.com`.
- Outside a home network nothing is stored at all.
- The window is drawn by Microsoft's WebView2 runtime, which is part of Windows and may contact Microsoft on its own.

## Build it

Requirements: Windows 10 or 11 (x64), [Node.js](https://nodejs.org/), [Rust](https://www.rust-lang.org/tools/install) with the MSVC C++ build tools, and the WebView2 runtime (part of Windows 11).

```powershell
cd dev
npm install
npm run tauri dev
```

A release build with a Windows setup file:

```powershell
cd dev
npm run tauri build
```

The setup file is written to `dev/src-tauri/target/release/bundle/nsis/`. The first build downloads the NSIS packaging tool.

To build only the program, without a setup file, add `-- --no-bundle`. The program is then `dev/src-tauri/target/release/HomeNetworkScanner.exe`, and it needs the file `resources/oui.csv` next to it.

## Tests

```powershell
cd dev
npm test -- --watch=false
```

```powershell
cd dev/src-tauri
cargo test
```

The core has about 380 Rust tests and the interface about 850 tests (Vitest). All test data is invented.

## Known limits

- Windows only, and IPv4 only.
- A device is seen only while it is on the same subnet as this PC. Devices behind another router are seen only if this PC is also connected to that router's network.
- Phones often use a randomized hardware address per network. Such a device is marked PRIVATE MAC and its maker cannot be known.
- The type of a device (TV, phone, printer) is not detected. You set it yourself.
- The setup file and the program are not signed, so Windows shows a warning the first time they run.

## Built with

Tauri 2, Rust (edition 2024), the `windows` crate, `rusqlite`, `tokio`, `reqwest`, Angular 22, TypeScript and Vitest.

The maker names come from the IEEE registration authority's public list of assigned hardware address prefixes (`dev/src-tauri/resources/oui.csv`).
