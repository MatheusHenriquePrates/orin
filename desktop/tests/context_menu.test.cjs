'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { attachContextMenu, buildContextMenuTemplate, normalizeCopyableLinkUrl } = require('../electron/context_menu.cjs')

const labels = (template) => template.map((item) => item.label ?? item.type)
const item = (template, label) => template.find((entry) => entry.label === label)

function fakeWebContents() {
  const calls = []
  const contents = new EventEmitter()
  for (const name of ['cut', 'copy', 'paste', 'selectAll']) contents[name] = () => calls.push(name)
  contents.isDestroyed = () => false
  return { contents, calls }
}

test('plain text without a selection only offers select all', () => {
  const { contents, calls } = fakeWebContents()
  const template = buildContextMenuTemplate({ selectionText: '', editFlags: { canSelectAll: true } }, { webContents: contents })
  assert.deepEqual(labels(template), ['Selecionar tudo'])
  item(template, 'Selecionar tudo').click()
  assert.deepEqual(calls, ['selectAll'])
})

test('selected text offers copy first', () => {
  const { contents, calls } = fakeWebContents()
  const template = buildContextMenuTemplate(
    { selectionText: 'oi', editFlags: { canCopy: true, canSelectAll: true } },
    { webContents: contents },
  )
  assert.deepEqual(labels(template), ['Copiar', 'separator', 'Selecionar tudo'])
  item(template, 'Copiar').click()
  assert.deepEqual(calls, ['copy'])
})

test('the composer offers cut, copy, paste and select all, following what the field allows', () => {
  const { contents, calls } = fakeWebContents()
  const template = buildContextMenuTemplate(
    { isEditable: true, selectionText: '', editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: true } },
    { webContents: contents },
  )
  assert.deepEqual(labels(template), ['Recortar', 'Copiar', 'Colar', 'separator', 'Selecionar tudo'])
  assert.equal(item(template, 'Copiar').enabled, false)
  assert.equal(item(template, 'Recortar').enabled, false)
  assert.equal(item(template, 'Colar').enabled, true)
  item(template, 'Colar').click()
  assert.deepEqual(calls, ['paste'])
})

test('a link offers its address, never a script', () => {
  const written = []
  const template = buildContextMenuTemplate(
    { selectionText: '', linkURL: 'https://example.com/docs', editFlags: { canSelectAll: true } },
    { clipboard: { writeText: (text) => written.push(text) } },
  )
  assert.deepEqual(labels(template), ['Copiar endereço do link', 'separator', 'Selecionar tudo'])
  item(template, 'Copiar endereço do link').click()
  assert.deepEqual(written, ['https://example.com/docs'])
  assert.equal(normalizeCopyableLinkUrl('javascript:alert(1)'), '')
})

test('the menu opens on the window that was clicked, and never on a destroyed one', () => {
  const { contents } = fakeWebContents()
  const popups = []
  let destroyed = false
  const window = { webContents: contents, isDestroyed: () => destroyed }
  attachContextMenu(window, { Menu: { buildFromTemplate: (template) => ({ popup: (options) => popups.push({ template, options }) }) } })
  const params = { selectionText: 'oi', editFlags: { canCopy: true, canSelectAll: true } }
  contents.emit('context-menu', {}, params)
  assert.equal(popups.length, 1)
  assert.equal(popups[0].options.window, window)
  contents.emit('context-menu', {}, { selectionText: '', editFlags: { canSelectAll: false } })
  destroyed = true
  contents.emit('context-menu', {}, params)
  assert.equal(popups.length, 1)
})
