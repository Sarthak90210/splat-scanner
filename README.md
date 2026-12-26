# Splat Scanner

A Windows app that turns iPhone photos into 3D maps. The phone takes guided photos in Safari and sends them to the laptop. The laptop works out the cameras and trains a Gaussian splat while the photos still arrive, shows it and keeps every scan.

## Use

Install `Splat.Scanner.Setup.exe` from the latest release on GitHub and open Splat Scanner. Point the iPhone's camera at the code in the corner of the window. The code is always there: in the gallery it opens the whole app on the phone, in a scan it opens that scan.
Phone and laptop must be on the same Wi-Fi. Windows asks about the network the first time: choose Allow.

- The phone and the window show the same scans and can do the same things: start a scan, add photos, change settings, build, stop, rename and delete.
- While you scan, triangles lie over the camera picture. They turn blue where there are enough photos.
- The map grows during the scan. The status line says what the laptop is doing and how long it will take. It learns how fast this laptop is from every build.
- Several scans can wait in line to be built. You can take photos for one while another is being built.
- Add files takes photos and videos you already have, on the laptop or from the phone's library.
- In a map: drag to turn, scroll or pinch to move closer, tap twice on something to turn around it. On the laptop, W A S D Q E walk. The walk button flies along the path you took, and the film button saves that as a video. The ruler measures between two points, once you have told it one real length. The frame button keeps one part of the map and removes the rest, also from the saved files. You can bring the rest back.
- A scan of one object, on a table or in the hand, keeps only the object. It also becomes an ordinary 3D model: the cube button shows it, and Settings saves it as a GLB file for Blender, Windows 3D Viewer and other programs. A setting keeps the surroundings of an object on a table, but then there is no 3D model.
- Photos that are not in the map are dimmed in the Photos tab. They did not overlap enough with the others.

Scans are kept in `Documents/Splat Scans`, one folder each, with the photos, `map.spz`, `map.ply`, `log.txt` and, for objects, `model.glb`. Settings in the gallery moves them all to another drive, or to any folder you pick on the laptop. The old copy is removed once everything has arrived. Settings also has a light and a dark look, for each device on its own.

## Work on it

- `npm start` builds the pages and opens the app from source.
- `npm test` runs the tests.
- `npm run check -- <folder>` works out the cameras of whole scenes and compares them with known ones. Run it before a release. `check/scenes.mjs` says what goes in the folder.
- `npm run dist` makes the installer in `release/`.

- `electron/main.js`: the window.
- `server/index.js`, `server/web.js`: the web server for the phone and the window.
- `server/library.js`: the scans on disk. `server/move.js`: taking them to another folder.
- `server/builds.js`: what gets worked on, and when. `server/pace.js`: the time left.
- `server/pipeline.js`: photos to map. It starts the programs below and passes the work between them.
- `server/masks.js`: which pixels count, for hiding people and cutting out held objects.
- `engine/spot.py`: a quick look for people, animals, screens and vehicles, on the Intel graphics chip. Only photos that show one get the careful mask.
- `server/cameras.js`, `server/graft.js`, `server/model.js`, `server/spirula-map.js`: where each photo was taken. New photos are placed into the model that is there.
- `engine/still.py`: takes things that lie around, such as a keyboard on the table, out of those cut-outs.
- `engine/held.py`: the points of something in the hand. It is enlarged first, because it fills little of a photo and is often smooth.
- `engine/straighten.py`: turns the photos of something in the hand until its front and back meet.
- `engine/alone.py`: which cut-outs show the object on the table, and which show something else.
- `engine/clean.py`: takes the smoke off the map of one object: faint splats that only some photos have on its cut-out.
- `engine/hem.py`: a clean lower edge for the 3D model.
- `engine/paint.py`: trims the 3D model to the outline of the map and paints it with the map's colours.
- `server/trainer.js` and `engine/worker.py`: the training. It is one process that keeps going while photos and cameras are added.
- `src/options.js`: every setting. A new one gets its control on both pages by itself.
- `src/App.jsx`, `src/Photos.jsx`, `src/Settings.jsx`, `src/Viewer.jsx`: the pages, the same on phone and laptop.
- `src/Firm.jsx`: shows the 3D model.
- `src/Capture.jsx`, `src/guide.js`: taking photos, and its rules.
- `src/coverage/`: the triangles over the camera picture. It follows corners in the video, on the phone itself.
- `src/Measure.jsx`, `src/Crop.jsx`, `server/crop.js`: the ruler, and keeping one part.
- `src/walk.js`: the path of the fly-through.

## Tools

`tools/` is too large for git. Maps need an NVIDIA graphics card. To build on another PC, install the app once and copy `%LOCALAPPDATA%/Programs/splat-scanner/resources/tools` here, or put these there:

- `tools/colmap`: COLMAP 4.2.1, `colmap-x64-windows-cuda.zip`, from https://github.com/colmap/colmap/releases
- `tools/spirula`: Spirula Studio 2026.12.15, `spirula-2026.12.15-windows-vulkan-x86_64.zip`, from https://github.com/harry7557558/spirula-studio/releases
- `tools/python`: the embeddable Python 3.11 for Windows, with numpy, scipy, Pillow, opencv-python-headless, plyfile, slangpy 0.42 and onnxruntime-directml 1.24.4
- `tools/held`, for scans of something in the hand: `loma_detector.onnx`, `loma_descriptor_dedode_b.onnx` and `loma_matcher_B128.onnx` from https://github.com/davnords/storage/releases/tag/loma, and `sam2.1_hiera_small_f16.ggml`, which Spirula downloads to `%LOCALAPPDATA%/spirula-studio/models` with `spirula sam track --model sam2.1-small`

The first build on a new PC downloads a small model for the masks, and the first scan of an object two more, of 690 and 156 MB. So each needs the internet once. Photos never leave the laptop.

## Licences of what is inside

- COLMAP, and PERF-GS by Electronic Arts (`engine/perf`, changed for this app): BSD 3-Clause, see `engine/perf/LICENSE` and `engine/perf/NOTICE.md`
- Spirula Studio: GPL 3.0. The app runs it as a separate program
- YOLOX (`engine/yolox_s.onnx`), SAM 2.1 and Grounding DINO: Apache 2.0
- LoMa: MIT, Copyright (c) 2026 Johan Edstedt. Its matcher builds on LightGlue: Apache 2.0
- The Python packages: see `tools/python/licences`
