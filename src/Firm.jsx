import { useEffect } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

// Shows the solid 3D model in place of the splats.
export default function Firm({ stage, src, onError }) {
  useEffect(() => {
    const { scene, wake } = stage
    const splats = (shown) => { if (stage.mesh) stage.mesh.visible = shown; wake() }
    let model
    let live = true
    new GLTFLoader().loadAsync(src).then((file) => {
      if (!live) return
      model = file.scene
      // Its colours come from the photos, light and shadow included, so it needs no lamps.
      model.traverse((part) => { if (part.isMesh) part.material = new THREE.MeshBasicMaterial({ map: part.material.map, side: THREE.DoubleSide }) })
      scene.add(model)
      splats(false)
    }, () => { if (live) onError('The 3D model could not be loaded.') })
    return () => {
      live = false
      if (!model) return
      scene.remove(model)
      model.traverse((part) => { if (part.isMesh) { part.geometry.dispose(); part.material.map?.dispose(); part.material.dispose() } })
      splats(true)
    }
  }, [stage, src])
  return null
}
