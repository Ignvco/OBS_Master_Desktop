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

test('Inicio usa el pre-vuelo del perfil y no introduce rótulos de simulación', () => {
  const tsx = fs.readFileSync(tsxPath, 'utf8');
  assert.ok(
    tsx.includes('const preflight = useProductionReadiness(productionProfile, obsStatus);'),
    'Debe evaluar el perfil configurado y el estado de OBS',
  );
  assert.doesNotMatch(tsx, /isSimulated/, 'No debe referenciar obsStatus.isSimulated en producción');
  assert.doesNotMatch(tsx, /Simulación/, 'No debe incluir el rótulo Simulación del prototipo');
  assert.ok(tsx.includes('aria-pressed={subTab === \'overview\'}'), 'El selector de subpestañas debe exponer aria-pressed');
  assert.ok(tsx.includes('PerformanceTab'), 'Debe mantener accesible PerformanceTab');
  assert.ok(tsx.includes('OBSSettingsTab'), 'Debe mantener accesible OBSSettingsTab');
  assert.ok(tsx.includes('RecoveryCenter'), 'Debe mantener accesible RecoveryCenter');
});

test('Piloto Inicio R3: Despejar gráficas único, etiquetas precisas y subpestañas fuera de .rc8-inicio-pilot', () => {
  const tsx = fs.readFileSync(tsxPath, 'utf8');
  const clearMatches = tsx.match(/Despejar gráficas/g) || [];
  assert.equal(clearMatches.length, 1, 'Despejar gráficas no debe duplicarse');
  assert.ok(tsx.includes('Episodios en Biblioteca'), 'El botón hacia Biblioteca debe rotular el destino con precisión');
  assert.doesNotMatch(tsx, /sincronizado con overlay/, 'No debe afirmar sincronización confirmada sin evidencia');
  assert.ok(
    tsx.includes('Subpestañas secundarias fuera de .rc8-inicio-pilot'),
    'PerformanceTab, OBSSettingsTab y RecoveryCenter deben renderizarse fuera de .rc8-inicio-pilot',
  );
});
