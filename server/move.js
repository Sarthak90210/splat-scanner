import fs from 'node:fs'
import path from 'node:path'

const NAME = 'Splat Scans'
export const folderIn = (place) => (path.basename(place) === NAME ? place : path.join(place, NAME))

export async function freeAt(dir) {
  const { bavail, bsize } = await fs.promises.statfs(dir)
  return bavail * bsize
}

// Every drive, with the folder the scans would get on it. On the drive with the Documents that is `usual`.
export async function places(usual) {
  const drives = await Promise.all([...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map(async (letter) => {
    const drive = `${letter}:\\`
    const folder = path.relative(path.parse(usual).root, drive) ? path.join(drive, NAME) : usual
    try { return { folder, free: await freeAt(drive) } } catch { return null }
  }))
  return drives.filter(Boolean)
}

// Everything that has to go from one folder to the other. Throws when it can't.
export async function planMove(from, to) {
  const inside = path.relative(from, to)
  if (!inside) throw new Error('Your scans are already there.')
  if (!path.isAbsolute(inside) && inside.split(path.sep)[0] !== '..') throw new Error('That folder is inside the one your scans are in now. Choose another one.')
  if (fs.existsSync(to) && fs.readdirSync(to).length) throw new Error(`There are already files in ${to}. Choose another folder.`)
  const all = fs.readdirSync(from, { recursive: true, withFileTypes: true }).map((entry) => ({ entry, name: path.relative(from, path.join(entry.parentPath, entry.name)) }))
  const folders = all.filter(({ entry }) => entry.isDirectory()).map(({ name }) => name)
  const files = all.filter(({ entry }) => entry.isFile()).map(({ name }) => ({ name, size: fs.statSync(path.join(from, name)).size }))
  const bytes = files.reduce((sum, { size }) => sum + size, 0)
  if (bytes > await freeAt(path.dirname(to))) throw new Error(`There is not enough room. Your scans need ${(bytes / 2 ** 30).toFixed(1)} GB.`)
  return { from, to, folders, files, bytes }
}

// Leaves the old folder as it is. When something goes wrong, what had arrived is removed again.
export async function copyAll({ from, to, folders, files, bytes }, onShare, signal) {
  try {
    fs.mkdirSync(to, { recursive: true })
    for (const folder of folders) fs.mkdirSync(path.join(to, folder), { recursive: true })
    let done = 0
    for (const { name, size } of files) {
      signal.throwIfAborted()
      await fs.promises.copyFile(path.join(from, name), path.join(to, name))
      if ((await fs.promises.stat(path.join(to, name))).size !== size) throw new Error(`${name} did not arrive whole.`)
      done += size
      onShare(done / bytes)
    }
  } catch (err) {
    await removeAll(to).catch(() => {})
    throw err
  }
}

export const removeAll = (dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
