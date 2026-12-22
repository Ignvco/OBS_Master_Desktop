import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..', '..');
const cssPath = path.join(rootDir, 'src', 'components', 'spaces', 'preparacionV10.css');
const tsxPath = path.join(rootDir, 'src', 'components', 'spaces', 'PreflightRundownSpace.tsx');

test('OM-06B Preparación CSS está encapsulado bajo .om06b-preparacion sin reglas globales ni impacto en overlays', () => {
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.ok(css.includes('.om06b-preparacion'), 'Debe definir .om06b-preparacion');
  assert.doesNotMatch(css, /(^|\n)\s*(body|html|:root|\*)\s*\{/, 'Sin selectores globales');
  assert.doesNotMatch(css, /--font-sans\s*:/, 'No debe alterar --font-sans de overlays');
  assert.ok(css.includes('[data-density="compact"]'), 'Debe soportar densidad compacta');
  assert.ok(css.includes('prefers-reduced-motion: reduce'), 'Debe respetar prefers-reduced-motion');
});

test('OM-06B PreflightRundownSpace preserva semántica Sin validar, Detalles por block.id y separación editorial/emisión', () => {
  const tsx = fs.readFileSync(tsxPath, 'utf8');
  assert.ok(tsx.includes("expandedActions===block.id"), 'Detalles debe asociarse por block.id, nunca por índice');
  assert.ok(tsx.includes('aria-expanded={isExpanded}'), 'Botón Detalles debe exponer aria-expanded');
  assert.ok(tsx.includes("aria-pressed={block.status==='completed'}"), 'Botón Completar/Reabrir debe exponer aria-pressed');
  assert.ok(tsx.includes("!liveConnected?'Sin validar':'Sin errores'"), 'Debe mostrar Sin validar sin conexión OBS real');
  assert.ok(tsx.includes('aria-label="Acciones editoriales del bloque"'), 'Debe agrupar acciones editoriales por separado');
  assert.ok(tsx.includes('aria-label="Acciones de emisión del bloque"'), 'Debe agrupar acciones de emisión por separado');
});

test('OM-06C Pre-vuelo, Guía editorial y formularios diferencian Añadir/Editar bloque y preservan confirmaciones', () => {
  const tsx = fs.readFileSync(tsxPath, 'utf8');
  assert.ok(tsx.includes("const modalTitle = isExistingBlock ? 'Editar bloque' : 'Añadir bloque';"), 'Debe diferenciar Añadir bloque de Editar bloque en título y aria-label');
  assert.ok(tsx.includes('aria-label={modalTitle}'), 'El diálogo debe usar aria-label diferenciado');
  assert.ok(tsx.includes('confirmación humana'), 'Pre-vuelo debe distinguir confirmación humana');
  assert.ok(tsx.includes('Detecciones de OBS (no certificaciones)'), 'Debe mantener aviso de no certificación en detecciones OBS');
});
