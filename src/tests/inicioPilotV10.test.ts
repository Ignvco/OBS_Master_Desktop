import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..', '..');
const cssPath = path.join(rootDir, 'src', 'components', 'spaces', 'inicioPilot.css');
const tsxPath = path.join(rootDir, 'src', 'components', 'spaces', 'MissionControlSpace.tsx');

test('Piloto Inicio CSS está estrictamente encapsulado bajo .rc8-inicio-pilot y sin reglas globales', () => {
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.ok(css.includes('.rc8-inicio-pilot'), 'Debe definir el contenedor raíz .rc8-inicio-pilot');
  assert.doesNotMatch(css, /(^|\n)\s*(body|html|:root|\*)\s*\{/, 'No debe contener selectores globales (body, html, :root, *)');
  assert.doesNotMatch(css, /--font-sans\s*:/, 'No debe sobrescribir --font-sans de los overlays');
  assert.ok(css.includes('prefers-reduced-motion: reduce'), 'Debe respetar prefers-reduced-motion');
  assert.ok(css.includes('focus-visible'), 'Debe mantener foco visible explícito');
});

test('Piloto Inicio conserva semántica RC.7 de isReady y no introduce rótulos de simulación', () => {
  const tsx = fs.readFileSync(tsxPath, 'utf8');
  assert.ok(
    tsx.includes('const isReady = obsStatus.virtualCamActive && obsStatus.connected;'),
    'Debe preservar la semántica RC.7 de isReady',
  );
  assert.doesNotMatch(tsx, /isSimulated/, 'No debe referenciar obsStatus.isSimulated en producción');
  assert.doesNotMatch(tsx, /Simulación/, 'No debe incluir el rótulo Simulación del prototipo');
  assert.ok(tsx.includes('aria-pressed={subTab === \'overview\'}'), 'El selector de subpestañas debe exponer aria-pressed');
  assert.ok(tsx.includes('PerformanceTab'), 'Debe mantener accesible PerformanceTab');
  assert.ok(tsx.includes('OBSSettingsTab'), 'Debe mantener accesible OBSSettingsTab');
  assert.ok(tsx.includes('RecoveryCenter'), 'Debe mantener accesible RecoveryCenter');
});
