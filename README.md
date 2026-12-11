# Car Health - OBD-II diagnostics for the browser

A small web app that talks to an ELM327 OBD-II adapter in your car, reads the stored and pending
fault codes, decodes them into plain English, shows live engine data, and builds a report you can
print, save as a PDF or share.

It runs entirely in the browser. There is no server, no build step and no account. It also works
with **no adapter at all**: the simulator is the default experience, so you can open the link and
see the whole app working in ten seconds.

**Live app:** https://mohamedadel50.github.io/car-health-diagnostics/

## Screenshots

Six screenshots of the live app, desktop and phone width: [open the gallery](https://mohamedadel50.github.io/car-health-diagnostics/screenshots.html)

## What it does

- **Live data** - engine RPM, coolant temperature, vehicle speed, battery voltage, intake air
  temperature, throttle position, engine load and mass air flow, refreshed about once a second.
- **Fault codes** - reads stored (mode 03), pending (mode 07) and permanent (mode 0A) codes, shows
  the engine light state, and explains each code: what it means, how serious it is, the likely
  causes and what to do next.
- **Report** - a clean session summary with the codes, the live readings (last, lowest, highest),
  the time and the adapter used. Print it to PDF, share it as text, or download it as an HTML file.
- **Installable** - a web app manifest and a service worker, so it adds to the phone home screen and
  still opens with no signal.

## Try it without a car

Open the app and tap **Start the simulator**. The simulator answers the same AT and OBD commands a
real adapter does, with raw ELM327 text, so the parsing code you see is the code that runs against a
real car. It drives a 40 second cycle (idle, accelerate, cruise, slow down), warms the coolant from
cold, and reports two stored codes, one pending code and the engine light on.

## Using a real adapter

1. Plug the adapter into the OBD-II port (under the dashboard on most cars, within about 1 m of the
   driver).
2. Turn the ignition on. The engine can be running or not; running gives better live data.
3. Open the app in Chrome or Edge on Android, or Chrome on a computer, and tap **Connect a Bluetooth
   adapter**.
4. Pick the adapter from the browser's device list. The app sends the standard setup commands
   (`ATZ`, `ATE0`, `ATL0`, `ATS0`, `ATH0`, `ATSP0`) and starts reading.

### Hardware that works, and what does not

The browser can only talk to **Bluetooth Low Energy (BLE)** adapters. This is the part most people
get wrong:

- **Works:** vLinker MC+ and MC-V2, OBDLink CX, OBDLink MX+, Vgate iCar Pro BLE 4.0, VEEPEAK BLE,
  and other adapters sold explicitly as BLE or "BT 4.0".
- **Does not work:** the very cheap "ELM327 v1.5" blue mini adapters. Almost all of them are
  Bluetooth **Classic**, which browsers cannot open. They work with Android apps such as Torque, not
  with a web page.
- **iPhone:** Safari has no Web Bluetooth. Use Chrome or Edge on Android, or a desktop computer, for
  the adapter. The simulator and the report work on iPhone.

Your car must speak OBD-II: petrol cars from about 2001 in Europe and 1996 in the US, diesel from
about 2004 in Europe. Older cars, and some vans and trucks, use other protocols.

## The honest limits

- The app reads the **engine and emission** systems, which is what OBD-II exposes. Airbags, ABS
  details, body computers and manufacturer-specific live data need the maker's own software. A
  chassis or body code may still show up, and the app will say it is outside its dictionary.
- The code explanations come from a built-in dictionary of common codes. A code that is not in it is
  still shown, with its system and family explained and an honest "not in dictionary" label.
- Clearing codes is deliberately not offered. Clearing a code removes the evidence a garage needs,
  and the car will simply set it again if the fault is still there.
- Readings are only as good as the adapter. Cheap clones can be slow, drop frames, or report values
  the car does not really support.
- This is not a substitute for a workshop diagnosis. Use it to understand what the car is telling
  you, and to know what to ask.

## Running the tests

The ELM327 protocol layer and the fault-code dictionary are plain modules with no DOM and no
Bluetooth, so they run in Node:

```bash
node --test tests/*.test.js
```

The suite covers response parsing, the command echo, `SEARCHING...` and `NO DATA`, adapter errors,
negative responses, malformed input, multi-frame replies, the odd-byte case, PID decoding for every
live value, DTC decoding for all four system letters, pending and permanent groups, the supported-PID
bitmap, the monitor status byte, and the dictionary's known, unknown and invalid code paths.

GitHub Actions runs the same command on every push and pull request (`.github/workflows/tests.yml`).

## Project layout

```
index.html        the four screens
styles.css        all styling, including the print stylesheet
app.js            screens, polling, simulator transport, Bluetooth transport, report
elm327.js         the protocol layer: parsing and decoding, no DOM (unit tested)
dtc.js            the fault-code dictionary and its fallbacks (unit tested)
sw.js             service worker for offline use
manifest.json     web app manifest
tests/            Node test suites for elm327.js and dtc.js
```

## Licence

MIT. See [LICENSE](LICENSE).

---

Designed by Eng. Mohamed Adel
