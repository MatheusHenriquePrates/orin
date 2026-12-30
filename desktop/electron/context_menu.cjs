'use strict'

const BLOCKED_LINK_PROTOCOLS = new Set(['javascript:', 'vbscript:'])

function normalizeCopyableLinkUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return ''
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (BLOCKED_LINK_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return ''
    }
    return trimmed
  } catch {
    return ''
  }
}

function isWebContentsAlive(webContents) {
  if (!webContents) return false
  if (typeof webContents.isDestroyed === 'function' && webContents.isDestroyed()) {
    return false
  }
  return true
}

function callWebContentsEdit(webContents, methodName) {
  if (!isWebContentsAlive(webContents)) return
  const fn = webContents[methodName]
  if (typeof fn === 'function') {
    fn.call(webContents)
  }
}

function writeClipboardText(clipboard, text) {
  if (!clipboard || typeof clipboard.writeText !== 'function' || typeof text !== 'string' || !text) {
    return false
  }
  try {
    clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function buildContextMenuTemplate(params, { webContents, clipboard } = {}) {
  const info = params && typeof params === 'object' ? params : {}
  const editFlags = info.editFlags && typeof info.editFlags === 'object' ? info.editFlags : {}
  const selectionText = typeof info.selectionText === 'string' ? info.selectionText.trim() : ''
  const hasSelection = selectionText.length > 0
  const isEditable = Boolean(info.isEditable)
  const linkUrl = normalizeCopyableLinkUrl(info.linkURL)

  const canCut = editFlags.canCut !== undefined ? Boolean(editFlags.canCut) : (isEditable && hasSelection)
  const canCopy = editFlags.canCopy !== undefined ? Boolean(editFlags.canCopy) : hasSelection
  const canPaste = editFlags.canPaste !== undefined ? Boolean(editFlags.canPaste) : isEditable
  const canSelectAll = editFlags.canSelectAll !== undefined ? Boolean(editFlags.canSelectAll) : true

  const template = []

  if (isEditable) {
    template.push(
      {
        label: 'Recortar',
        accelerator: 'CmdOrCtrl+X',
        enabled: canCut,
        click: () => callWebContentsEdit(webContents, 'cut'),
      },
      {
        label: 'Copiar',
        accelerator: 'CmdOrCtrl+C',
        enabled: canCopy,
        click: () => callWebContentsEdit(webContents, 'copy'),
      },
      {
        label: 'Colar',
        accelerator: 'CmdOrCtrl+V',
        enabled: canPaste,
        click: () => callWebContentsEdit(webContents, 'paste'),
      },
      { type: 'separator' },
      {
        label: 'Selecionar tudo',
        accelerator: 'CmdOrCtrl+A',
        enabled: canSelectAll,
        click: () => callWebContentsEdit(webContents, 'selectAll'),
      },
    )
    if (linkUrl) {
      template.push(
        { type: 'separator' },
        {
          label: 'Copiar endereço do link',
          click: () => writeClipboardText(clipboard, linkUrl),
        },
      )
    }
    return template
  }

  if (hasSelection && canCopy) {
    template.push({
      label: 'Copiar',
      accelerator: 'CmdOrCtrl+C',
      enabled: true,
      click: () => callWebContentsEdit(webContents, 'copy'),
    })
  }

  if (linkUrl) {
    template.push({
      label: 'Copiar endereço do link',
      click: () => writeClipboardText(clipboard, linkUrl),
    })
  }

  if (canSelectAll) {
    if (template.length > 0) {
      template.push({ type: 'separator' })
    }
    template.push({
      label: 'Selecionar tudo',
      accelerator: 'CmdOrCtrl+A',
      enabled: true,
      click: () => callWebContentsEdit(webContents, 'selectAll'),
    })
  }

  return template
}

function attachContextMenu(window, { Menu, clipboard } = {}) {
  if (!window || !window.webContents || typeof window.webContents.on !== 'function') return
  if (!Menu || typeof Menu.buildFromTemplate !== 'function') return

  window.webContents.on('context-menu', (_event, params) => {
    if (typeof window.isDestroyed === 'function' && window.isDestroyed()) return
    const template = buildContextMenuTemplate(params, {
      webContents: window.webContents,
      clipboard,
    })
    if (template.length === 0) return
    const menu = Menu.buildFromTemplate(template)
    if (menu && typeof menu.popup === 'function') {
      menu.popup({ window })
    }
  })
}

module.exports = {
  attachContextMenu,
  buildContextMenuTemplate,
  normalizeCopyableLinkUrl,
}
