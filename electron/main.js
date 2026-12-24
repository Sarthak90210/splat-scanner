import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, dialog, Menu, nativeImage, nativeTheme, Notification, powerSaveBlocker, session, shell } from 'electron'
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

// The folder the scans were moved to. Asks when it is gone, because an empty gallery would look like lost scans.
function findLibrary(usual, home) {
  if (!fs.existsSync(home)) return usual
  const folder = fs.readFileSync(home, 'utf8')
  while (folder !== usual && !fs.existsSync(folder)) {
    const choice = dialog.showMessageBoxSync({
      type: 'warning', buttons: ['Try again', 'Use Documents this time', 'Close'], defaultId: 0, cancelId: 2, noLink: true,
      message: 'Your scans folder cannot be found', detail: `It should be at ${folder}\n\nConnect the drive it is on and try again. Or use the scans folder in Documents this time. Your scans on that drive stay as they are.`,
    })
    if (choice === 1) return usual
    if (choice === 2) return null
  }
  return folder
}

async function open() {
  const usual = path.join(app.getPath('documents'), 'Splat Scans')
  const home = path.join(app.getPath('userData'), 'scans-folder.txt')
  const library = process.env.SPLAT_LIBRARY ?? findLibrary(usual, home)
  if (!library) return app.exit()
  server = await startServer({
    library,
    usual,
    tools: path.join(app.isPackaged ? process.resourcesPath : root, 'tools'),
    web: path.join(root, 'web'),
    certDir: path.join(app.getPath('userData'), 'certificate'),
    chooseFolder: async () => (await dialog.showOpenDialog(window, { title: 'Where should your scans be kept?', buttonLabel: 'Keep scans here', properties: ['openDirectory', 'createDirectory'] })).filePaths[0],
    remember: (folder) => fs.writeFileSync(home, folder),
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
  const [chosen] = await session.defaultSession.cookies.get({ name: 'look' }) // see src/look.js
  const night = chosen?.value === 'dark' || (chosen?.value !== 'light' && nativeTheme.shouldUseDarkColors)
  window = new BrowserWindow({ width: 1360, height: 860, minWidth: 900, minHeight: 600, backgroundColor: night ? '#1a1c1b' : '#e6e8e7', title: 'Splat Scanner',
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
