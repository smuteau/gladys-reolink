# Reolink in Gladys

This integration brings your **Reolink** cameras into Gladys: the image on the dashboard, live video, instant detections as scene triggers, and control of the spotlight, the siren, the infrared LEDs and the motorized heads depending on the model.

Everything happens **on your local network**. No Reolink account is needed, and no image ever goes through a cloud.

## What you need

- One or more Reolink cameras on the same network as Gladys — standalone, or paired with a **Home Hub** or an **NVR**.
- The username and password you use to log into those cameras (the ones from the Reolink app, usually `admin`).
- Gladys 5.3.0 or later.

That is all. There is no account to create and no API key to request.

> **Battery cameras** (Argus, Go…) are usually reached through their Home Hub or NVR: on their own, most of them do not offer the local API this integration uses.

## Setup

1. In Gladys, open **Integrations → Install an integration** and install Reolink.
2. In the configuration screen, fill in the **username** and **password** of your cameras.
3. Click **Test the connection**: Gladys looks for your cameras and reports what each one can do, whether it reports its detections instantly, and whether its live view is available.
4. Go to **Discover** and run a scan: your cameras appear there, ready to be added. Behind a Home Hub or an NVR, each camera becomes its own device.

### Recommended camera settings

Recent Reolink firmwares ship with some network services turned **off**. In the Reolink app, open **Settings → Network → Advanced → Server settings** (the wording varies slightly between app versions) and enable:

- **HTTP** (or **HTTPS**) — needed for everything: it is how Gladys talks to the camera. Without it the camera is never found, even when its RTSP stream works elsewhere;
- **RTSP** — needed for the live video;
- **ONVIF** — needed for instant detections (see below).

The connection test tells you, camera by camera, when RTSP is off.

### If a camera is not found

Gladys looks for your cameras with a network broadcast, which some routers filter. You can also turn on **Search the whole local network**, in the Advanced section: Gladys then asks every address of your local network, without sending any password, whether a Reolink camera is there. The cameras whose HTTP or HTTPS is on are found; those where it is off are named (they still answer the Reolink app), so that you know what to turn on. This option is off by default: it sends up to 762 short connections per network, which an intrusion detection system may take for a port scan. To know which network to ask, Gladys also runs an SSDP search, only when the option is on.

Most battery cameras on their own (Argus, Solar Floodlight Cam…) are not found, neither by the broadcast nor by the search of the whole local network: even awake, they open none of the ports this integration uses, and only answer the Reolink app. To use one in Gladys, pair it with a Reolink **Home Hub** (or an NVR), then run a scan again: the hub is found, and the camera becomes a device of its own behind it.

A camera on another VLAN is never found: in that case, enter its address under **Camera addresses**, in the Advanced section:

```
192.168.1.42, 192.168.1.43
```

If a camera does not use the standard port, add it: `192.168.1.42:8000`.

### If your cameras do not share the same password

Fill in the exceptions under **Accounts per camera**:

```
192.168.1.42|gladys|MyPassword
```

Cameras absent from that list use the global account.

## What you get

Each camera gets **the features it actually has**. The integration asks the camera rather than trusting its model name: two cameras of the same range can differ.

| Feature                   | On which cameras                           |
| ------------------------- | ------------------------------------------ |
| Image                     | All                                        |
| Live video                | All (RTSP enabled)                         |
| Motion                    | All                                        |
| Person / Vehicle / Animal | Models with AI detection                   |
| Doorbell                  | Video doorbells                            |
| Battery                   | Battery and solar models                   |
| Charging                  | Battery and solar models                   |
| Spotlight                 | Models with a white spotlight              |
| Siren                     | Models with an alarm speaker               |
| Infrared                  | Most models                                |
| Move (arrows)             | Motorized cameras (pan/tilt, or zoom only) |
| Preset                    | Motorized cameras with positions saved     |

### Detections

There are two ways a camera reports what it sees, and the integration picks the best one for each camera on its own:

- **Instantly, over ONVIF** — wired cameras reached directly **push** their motion, person, vehicle, animal and doorbell events the moment they happen, and say when they end. This is the default, as long as ONVIF is enabled on the camera.
- **By regular checks** — battery cameras, cameras behind a Home Hub or an NVR, and cameras with ONVIF turned off are asked regularly. The check interval (15 seconds by default) is then the detection delay.

If a camera stops answering over ONVIF, it falls back to regular checks by itself, and goes back to ONVIF as soon as it answers again. You can turn ONVIF off entirely with the **Instant detections (ONVIF)** option in the Advanced section.

A detection also triggers an image capture, so the widget shows what happened without waiting.

The person, vehicle and animal detections appear as motion sensors named "Person", "Vehicle" and "Animal": use them in a scene trigger like any motion sensor, for instance "when a person is detected at the gate, turn on the porch light".

### Doorbell

The doorbell button appears as a **Doorbell** feature: the dashboard shows "Ringing" during a ring, then the time of the last one.

To start a scene when someone rings, pick the **"Reolink: doorbell pressed"** trigger (see Scene triggers). The scenes already made with "If the doorbell rings" keep working.

### A fresh image in a scene

The scene editor offers **"Reolink: take a fresh image"**: it captures a new image of the camera you pick, right away. Put it just before **"Send a camera image"**, for instance "when the doorbell rings, take a fresh image of the doorbell and send it to me": without it, the image sent is the last one taken, which can be several minutes old. A battery camera is woken up for it, unless its battery is below the level where no image is captured (see Battery protection).

### Scene triggers

The scene editor offers four Reolink triggers. Their **Cameras** field left empty applies to every camera (every doorbell for the doorbell press): one scene is enough instead of one per camera.

| Trigger                         | When                                                                                                       | Variables                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **Reolink: detection**          | A camera detects motion, a person, a vehicle or an animal (**Detection** field, empty = all)               | Camera name, detection (`motion`, `person`, `vehicle`, `animal`) |
| **Reolink: doorbell pressed**   | Someone presses the button of a Reolink doorbell                                                           | Camera name                                                      |
| **Reolink: camera offline**     | A camera stopped answering for at least a minute: power cut, Wi-Fi, empty battery, out of range of its hub | Camera name                                                      |
| **Reolink: camera back online** | A camera reported offline answers again                                                                    | Camera name                                                      |

When **Reolink: detection** fires, the camera image is already the one of the detection. "Send a camera image" sends the image of the camera picked in that action, so to receive the image of the detection, pick the same camera in the trigger and in the action, for example "when a person is detected at the gate, send me the image of the gate". With several cameras in the trigger, add the **Camera name** variable to the message text to know which one detected. One exception: a battery camera below the level where no image is captured keeps its previous image. A person walking by often triggers motion too: with the **Detection** field empty, the scene then runs twice; pick the types you want to avoid it. Pressing the button of a doorbell is not part of it (it has its own trigger); its motion and person detections are.

**Reolink: doorbell pressed** also fires once the image is captured, with the same exception for a battery doorbell: no need to add "Reolink: take a fresh image". To receive the image of the person who rings, pick your doorbell in the trigger and in "Send a camera image". A camera without a doorbell never fires it, even when picked in the **Cameras** field.

A camera asleep behind a Home Hub is not offline: its hub says it is there, without waking it up. A camera that was already not answering when the integration started fires nothing, so that it is not reported again at every restart or update. A camera that sends its detections over ONVIF counts as answering as long as its stream works: its outage is only seen once the stream fails and the regular check takes over, which can take longer than a minute.

### Dashboard widgets

Three widgets come with the integration:

- **Reolink camera** shows one camera: its last image, its battery, the time of its last detections ("now" during a detection, with the date before today) and its buttons. **New image** takes an image right away; **Turn the spotlight on** or **Turn the spotlight off** follows the real state of the spotlight; **Siren** asks for a confirmation before sounding it, then becomes **Stop the siren**; **Preset** sends a motorized camera to one of its saved positions. Each button only shows when the camera has the function.
- **Reolink cameras** lists the chosen cameras, or all of them when the **Cameras** field is left empty (8 at most): a thumbnail, the type of the last detection in a coloured badge (motion in light blue, person in orange, vehicle in blue, animal in green, doorbell in red) and below it its time, after **Offline** when the camera no longer answers, before the battery level of a battery camera. **Refresh the images** captures an image of each camera of the list right away, and of no other.
- **Reolink detections** shows in large the image taken at the start of a detection, to look back at what happened: the camera image itself is replaced at every refresh (every minute on a wired camera). Above it, the type, the camera, the time (with the date before today) and its place among the detections shown. **Older** and **Newer** move from one detection to the next. The **Camera** and **Type** rows say what is shown, and the buttons of the same name change it (**All** the cameras of the **Cameras** field, or one; **All** the types, or one). Two widgets set to the same cameras share this choice and the image shown; set to different cameras, each one browses on its own. A battery camera below the level where no image is taken adds no image.

Showing a widget never wakes a camera: it shows the last image Gladys received. Only the buttons send a command; an image asked for by a button respects the battery protection, like the button of the configuration. The times and the images of the detections are saved in the integration and survive a restart or an update; nothing is kept of the detections from before this version was installed.

#### The images kept by the Reolink detections widget

These images can show people who passed in front of your cameras. They are only saved while a **Reolink detections** widget is in use: nothing is kept until one has been shown, and the saving stops after 30 days without the widget shown, for example once you have removed it from the dashboard. It starts again as soon as a widget is shown. While the saving is on, the integration keeps, for each detection, the image taken at its start, with the camera, the type and the time, and nothing else:

- **where**: in the data folder of the integration, on your Gladys;
- **how many**: the last 8 images of each type for each camera, so that a run of motions does not push out the image of a person, and 50 MB at most for all the cameras together, the oldest going first;
- **how long**: 7 days at most, even once the saving has stopped;
- **deletion**: the images of a camera are deleted when you delete it from Gladys, and all of them when you uninstall the integration.

### Motorized cameras (PTZ)

- **Move** shows arrows on the dashboard. Each press moves the camera by one small step, which stops by itself — a scene sending a movement never leaves the camera turning. A camera with a zoom lens only gets the zoom buttons.
- **Preset** lists the positions saved in the Reolink app, by name. Pick one to move the camera there, from the dashboard or from a scene.

The list of positions is read when the camera is discovered: after saving a new position in the Reolink app, run a scan again. The **List the PTZ presets** action shows what each camera has saved right now.

### Charging

Battery and solar cameras also get a **Charging** feature: it is on while the camera is being recharged, by its charger or by its solar panel, and off once it is full or unplugged. Use it in a scene — "when the garden camera stops charging, notify me" — or simply to check that a solar panel still does its job.

## Battery protection

Capturing an image is what drains a battery or solar camera the most. The integration therefore backs off before the battery reaches a critical level:

- **below 60%**: the automatic refresh stops. Opening the widget or a detection still captures an image;
- **below 40%**: no image is captured at all;
- **back to normal** as soon as the camera is put back on its charger, or once it reaches **80%** on solar.

That 80% is deliberately well above the pause threshold: resuming just over it would restart the drain immediately. Avoid setting it to 100% — a solar camera charges in bursts and rarely reads exactly full, which would leave it paused for good with no charger to put it on.

The battery level and the detections keep being read in every case: they cost almost nothing, and they are what tells when the camera has recharged.

A battery camera that **stops answering** — deep sleep, refused session, network down — is also brought back to on-demand: its last known level can no longer be trusted, and a silent camera is more likely to be empty than fine.

Behind a Home Hub, the hub also tells which cameras are **asleep**: a sleeping camera is never woken up by the automatic refresh, whatever its level.

### A capture interval of their own

Battery cameras have their **own refresh interval**, independent of the wired ones. Spacing out the captures of a solar model therefore costs nothing to the freshness of your mains-powered cameras.

| Setting                         | Default       | Applies to           |
| ------------------------------- | ------------- | -------------------- |
| Image refresh interval          | 60s           | wired cameras only   |
| Battery camera refresh interval | 900s (15 min) | battery/solar models |

This is the single most effective setting: what costs the battery is **waking the camera up**, far more than the image itself. In winter, or if your panel gets little sun, lengthen that interval and raise the pause threshold.

Every threshold is configurable, and wired cameras are never affected.

## Frequently asked questions

**The dashboard image is frozen.**
Check the refresh interval in the Advanced section. If the camera runs on battery, it may be paused: look at its battery level.

**Live video does not start.**
Live goes through the camera RTSP stream. Run **Test the connection**: it says when RTSP is disabled on a camera. Enable it in the Reolink app (Settings → Network → Advanced → Server settings), then run a scan again.

**My detections arrive with a delay.**
The camera is checked regularly instead of pushing its events. Run **Test the connection**: a camera listed with "detections checked periodically" either runs on battery, sits behind a Home Hub or an NVR, or has ONVIF turned off. In the last case, enable ONVIF in the Reolink app and run a scan again.

**A camera was found but Gladys says the credentials are refused.**
The account used must be allowed to read the camera settings. A restricted user works, but a "guest" account does not always have the required rights.

**My spotlight switches itself off.**
The camera applies its own lighting schedule. When you turn the spotlight on from Gladys, the integration widens that schedule to the whole day, and puts your own settings back when you turn it off from Gladys. A change made in the Reolink app in between takes over.

**The Preset list is missing a position.**
The positions are read when the camera is discovered. Run a scan again after saving a new position in the Reolink app.

**A camera behind my Home Hub does not appear.**
The hub only lists the cameras it can currently reach. Check that the camera is powered and in range of the hub, then run a scan again.

**A camera comes back as a new device after a reboot.**
Some cameras, such as the Video Doorbell PoE, change their serial number at every start. The integration now recognizes them by the UID shown in the Reolink app, which does not change. After updating the integration, open **Discover** and run a scan: the camera you already added turns to "Already added" and keeps its history, your scenes and your widgets. Before that scan, Discover may still offer it as new: do not add anything.

If Gladys already created several devices for the same camera, keep the one you want, delete the others in the **Devices** tab, then run a scan again.

**A camera does not appear in Discover.**
First open the **Configuration** tab: a message at the top of the page may tell you why. A camera that matches several of your devices waits for you to choose which one to keep: the message gives their names, and the camera is not offered until then, so that one more device is not created. Your devices keep working. Once the others are deleted, run a scan again: the device you kept is recognized, and the message goes away. In the other cases, see "If a camera is not found" above.

**A battery camera added before version 1.4.0 has no Charging feature.**
The feature is new: open **Discover**, run a scan and **update** the camera. The feature is added; the existing ones, their history and your scenes are kept.
