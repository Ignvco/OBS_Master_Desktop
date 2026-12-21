import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..', '..');
const headerPath = path.join(rootDir, 'src', 'components', 'common', 'Header.tsx');
const shellCssPath = path.join(rootDir, 'src', 'components', 'common', 'shellV10.css');
const appPath = path.join(rootDir, 'src', 'App.tsx');

test('OM-05B Shell CSS está estrictamente encapsulado bajo .om05b-shell sin reglas globales ni sobrescritura de overlays', () => {
  const css = fs.readFileSync(shellCssPath, 'utf8');
  assert.ok(css.includes('.om05b-shell'), 'Debe definir .om05b-shell');
  assert.doesNotMatch(css, /(^|\n)\s*(body|html|:root|\*)\s*\{/, 'Sin selectores globales');
  assert.doesNotMatch(css, /--font-sans\s*:/, 'No debe alterar --font-sans de overlays');
  assert.ok(css.includes('prefers-reduced-motion: reduce'), 'Debe respetar prefers-reduced-motion');
});

test('OM-05B Header reproduce los 5 destinos V10, aria-current, episodio inferior y cero simulaciones', () => {
  const tsx = fs.readFileSync(headerPath, 'utf8');
  for (const label of ['Inicio', 'Preparación', 'En vivo', 'Content Studio', 'Biblioteca']) {
    assert.ok(tsx.includes(`label: '${label}'`), `Debe incluir destino ${label}`);
  }
  assert.ok(tsx.includes('aria-current={isActive ? \'page\' : undefined}'), 'Debe exponer aria-current="page"');
  assert.ok(tsx.includes('STDQ Studio'), 'Debe mostrar breadcrumb STDQ Studio');
  assert.ok(tsx.includes("activeSpace === 'inicio' || activeSpace === 'preparacion'"), 'Debe mostrar selector de densidad solo donde cambia geometría real');
  assert.ok(tsx.includes('disabled={railForced}'), 'Debe deshabilitar botón de contraer cuando la contracción es obligatoria');
  assert.doesNotMatch(tsx, /Ensayo|Simulación|simulada|demostración/, 'Cero etiquetas de simulación en producción');
});

test('OM-05B App auto-contrae el rail en Content Studio y mantiene En Vivo en densidad balanced', () => {
  const app = fs.readFileSync(appPath, 'utf8');
  assert.ok(app.includes("activeSpace === 'content-studio' || viewportNarrow"), 'Debe forzar contracción en Content Studio o ancho estrecho');
  assert.ok(app.includes("if (railForced) return;"), 'No debe mutar la preferencia guardada durante contracción forzada');
  assert.ok(app.includes("activeSpace === 'en-vivo' ? 'balanced' : density"), 'Debe forzar densidad balanced en En Vivo');
});
