import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const navStart = html.indexOf('<nav class="nav" id="primaryNavigation" aria-label="Navegación principal">');
const navEnd = html.indexOf('</nav>', navStart);
assert.ok(navStart >= 0 && navEnd > navStart, 'Debe existir una navegación principal única y delimitable.');
const nav = html.slice(navStart, navEnd + '</nav>'.length);

for (const [view, label] of [
  ['dashboard', 'Inicio'],
  ['agenda', 'Agenda'],
  ['clients', 'Clientes'],
  ['conversations', 'Mensajes'],
]) {
  assert.ok(nav.includes('data-view="' + view + '"'), 'Debe conservarse ' + view + '.');
  assert.ok(nav.includes('>' + label + '</span>'), 'La etiqueta debe ser clara: ' + label + '.');
}
assert.ok(nav.includes('id="navMoreToggle"'));
assert.ok(nav.includes('aria-expanded="false"'));
assert.ok(nav.includes('aria-controls="navMoreMenu"'));
assert.ok(nav.includes('id="navMoreMenu"'));
for (const view of ['revenue', 'ai', 'marketing', 'reports', 'settings', 'platform-admin']) {
  assert.ok(nav.includes('data-view="' + view + '"'), 'No debe desaparecer ' + view + '.');
}
assert.match(nav, /class="nav-logout"[^>]*onclick="logout\(\)"/);
const views = [...nav.matchAll(/data-view="([^"]+)"/g)].map(match => match[1]);
assert.equal(new Set(views).size, views.length, 'No debe haber accesos duplicados.');
for (const view of views) assert.ok(html.includes('id="view-' + view + '"'), 'Debe existir la vista ' + view + '.');
assert.ok(views.length >= 10, 'Deben seguir disponibles todas las vistas actuales.');

assert.match(html, /\.nav-more-menu\.open\s*\{display:grid\}/);
assert.match(html, /navMoreToggle\?\.addEventListener\("click"/);
assert.match(html, /event\.key==="Escape"&&navMoreMenu\?\.classList\.contains\("open"\)/);
assert.match(html, /if\(wrap&&!wrap\.contains\(event\.target\)\)closeMoreMenu\(\)/);
assert.match(html, /if\(restoreMoreFocus\)moreToggle\?\.focus\(\)/);
assert.ok(html.includes('window.cbIsPlatformAdmin?.()!==true'));
assert.ok(html.includes('window.cbIsPlatformAdmin?.()===true'));
assert.match(html, /id="mobileMenuToggle"/);
assert.match(html, /\.sidebar\.is-open\s*\{/);
assert.match(html, /@media \(max-width:700px\)|@media \(max-width: 700px\)/);
assert.match(html, /\.sidebar \.nav-more-menu\{max-height:min\(54vh,390px\)/);

console.log('CitaBot simple navigation, route access, and responsive drawer: OK');
