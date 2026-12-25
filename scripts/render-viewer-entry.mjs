import * as THREE from 'three';
import { compileHole } from '../src/course/compiler.ts';
import {
  resolveFeaturedHoleIndex,
  resolveHoleViewpoint,
  viewpointFromPositionAndTarget,
} from '../src/course/schema.ts';
import { createSceneRenderer } from '../src/scene/renderer.ts';
import { WaterEffectsManager } from '../src/scene/water-effects.ts';

async function run() {
  try {
    const [courseRes, cfgRes] = await Promise.all([
      fetch('/course.json'),
      fetch('/config.json'),
    ]);
    const course = await courseRes.json();
    const cfg = await cfgRes.json();

    const width = Number(cfg.width) || 1280;
    const height = Number(cfg.height) || 800;
    const timeSec = typeof cfg.timeSec === 'number' ? cfg.timeSec : 1.2;

    const holeIndex =
      typeof cfg.holeIndex === 'number'
        ? Math.max(0, Math.min(course.holes.length - 1, cfg.holeIndex))
        : resolveFeaturedHoleIndex(course);
    const hole = course.holes[holeIndex];

    const canvas = document.getElementById('c');
    canvas.width = width;
    canvas.height = height;

    const sceneRenderer = createSceneRenderer(canvas);
    sceneRenderer.renderer.setSize(width, height, false);
    sceneRenderer.camera.aspect = width / height;
    sceneRenderer.camera.updateProjectionMatrix();

    const compiled = compileHole(
      hole,
      course.environment.terrainColor,
      course.environment.groundColor
    );
    sceneRenderer.scene.add(compiled.renderGroup);
    sceneRenderer.applyEnvironment(course.environment, compiled.bounds);

    const waterFx = new WaterEffectsManager();
    waterFx.setWaterfalls(compiled.waterfalls);
    waterFx.setFlowPaths(compiled.riverFlowPaths);
    waterFx.setLavaPonds(compiled.lavaPonds);
    sceneRenderer.scene.add(waterFx.group);

    // Advance animated obstacles, water shader, flow streaks & waterfall mist to `timeSec`
    compiled.movingObstacles.update(timeSec);
    const steps = Math.max(1, Math.round(timeSec / 0.033));
    for (let i = 0; i < steps; i++) {
      waterFx.update(0.033);
    }
    sceneRenderer.updateWater(timeSec);
    compiled.updateLava(timeSec);

    const defaultView = resolveHoleViewpoint(hole, {
      min: [compiled.bounds.min.x, compiled.bounds.min.y, compiled.bounds.min.z],
      max: [compiled.bounds.max.x, compiled.bounds.max.y, compiled.bounds.max.z],
    });

    const pos = Array.isArray(cfg.pos) ? cfg.pos : defaultView.position;
    let yawDeg =
      typeof cfg.yawDeg === 'number' ? cfg.yawDeg : defaultView.yawDeg;
    let pitchDeg =
      typeof cfg.pitchDeg === 'number' ? cfg.pitchDeg : defaultView.pitchDeg;

    sceneRenderer.camera.position.set(pos[0], pos[1], pos[2]);
    if (Array.isArray(cfg.target)) {
      sceneRenderer.camera.lookAt(cfg.target[0], cfg.target[1], cfg.target[2]);
      const resolved = viewpointFromPositionAndTarget(pos, cfg.target);
      yawDeg = resolved.yawDeg;
      pitchDeg = resolved.pitchDeg;
    } else {
      const euler = new THREE.Euler(
        (pitchDeg * Math.PI) / 180,
        (yawDeg * Math.PI) / 180,
        0,
        'YXZ'
      );
      sceneRenderer.camera.quaternion.setFromEuler(euler);
    }
    sceneRenderer.camera.updateMatrixWorld(true);
    sceneRenderer.renderer.render(sceneRenderer.scene, sceneRenderer.camera);

    const mime =
      cfg.mimeType === 'image/jpeg' || cfg.mimeType === 'image/webp'
        ? cfg.mimeType
        : 'image/png';
    const quality =
      typeof cfg.quality === 'number' ? cfg.quality : 0.88;
    const dataUrl =
      mime === 'image/png'
        ? canvas.toDataURL('image/png')
        : canvas.toDataURL(mime, quality);
    await fetch('/result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ok: true,
        holeIndex,
        holeName: hole.name,
        courseName: course.name,
        position: pos,
        yawDeg,
        pitchDeg,
        dataUrl,
      }),
    });
  } catch (err) {
    await fetch('/result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ok: false,
        error: String(err?.stack || err),
      }),
    });
  }
}

void run();
