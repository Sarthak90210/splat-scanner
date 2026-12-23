import path from 'node:path'
import { app, BrowserWindow, dialog, Menu, nativeImage, Notification, powerSaveBlocker, shell } from 'electron'
import { progressOf } from '../src/progress.js'
import { startServer } from '../server/index.js'

const root = path.join(import.meta.dirname, '..')
let server
let window
let awake = null
let check
let note // kept, or a click on it could get lost

// The window draws on the processor's own graphics chip. That leaves the whole NVIDIA card to the maps being built.
app.commandLine.appendSwitch('force_low_power_gpu')
app.setAppUserModelId('local.splat-scanner') // the appId in package.json: Windows wants it for notifications

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (!window) return // still starting
    if (window.isDestroyed()) return app.relaunch() // closing, so it opens again after that
    if (window.isMinimized()) window.restore()
    window.focus()
  })
  app.on('window-all-closed', async () => { await server.stop(); app.quit() })
  app.whenReady().then(open).catch((err) => { dialog.showErrorBox('Splat Scanner could not start', err.stack); app.exit(1) })
}

async function open() {
  server = await startServer({
    library: process.env.SPLAT_LIBRARY ?? path.join(app.getPath('documents'), 'Splat Scans'),
    tools: path.join(app.isPackaged ? process.resourcesPath : root, 'tools'),
    web: path.join(root, 'web'),
    certDir: path.join(app.getPath('userData'), 'certificate'),
    openFolder: (dir) => shell.openPath(dir),
    trash: (dir) => shell.trashItem(path.normalize(dir)),
    // Windows makes these off the main thread, so uploads don't stall while someone scrolls through the photos.
    thumbnail: async (file) => (await nativeImage.createThumbnailFromPath(file, { width: 360, height: 360 })).toJPEG(80),
    onChange: showProgress,
    onDone: (scan) => {
      if (window.isDestroyed() || window.isFocused()) return
      window.flashFrame(true) // also seen when notifications are turned off in Windows
      note = new Notification({ title: scan.name, body: scan.stage === 'done' ? `The map is ready. ${scan.map.placed} photos are in it.` : `The build failed. ${scan.error}` })
      note.on('click', () => { if (window.isMinimized()) window.restore(); window.focus(); window.loadURL(`${server.url}#${scan.id}`) })
      note.show()
    },
  })
  Menu.setApplicationMenu(null)
  window = new BrowserWindow({ width: 1360, height: 860, minWidth: 900, minHeight: 600, backgroundColor: '#e6e8e7', title: 'Splat Scanner',
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#00000000', symbolColor: '#7b807e', height: 40 },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.on('close', (event) => {
    if (!server.building()) return
    const choice = dialog.showMessageBoxSync(window, {
      type: 'question', buttons: ['Close and stop the build', 'Keep building'], defaultId: 1, cancelId: 1,
      message: 'A map is still being built', detail: 'Your photos stay saved. You can build the map again later.',
    })
    if (choice === 1) event.preventDefault()
  })
  await window.loadURL(server.url)
}

// Shows the build on the taskbar button, and keeps the laptop from falling asleep during a build or a scan.
function showProgress() {
  const scan = server?.building()
  if (window && !window.isDestroyed()) window.setProgressBar(scan ? progressOf(scan) : -1)
  const busy = scan || server?.scanning()
  if (busy && awake == null) awake = powerSaveBlocker.start('prevent-app-suspension')
  if (!busy && awake != null) { powerSaveBlocker.stop(awake); awake = null }
  clearTimeout(check)
  if (busy) check = setTimeout(showProgress, 60000) // nothing else tells when a scan was left alone
}
