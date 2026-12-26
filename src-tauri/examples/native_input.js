;(() => {
  const field = document.querySelector('input[placeholder^="搜索标题"]')
  if (!field || window.nativeInputStarted) return
  window.nativeInputStarted = true
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const send = (payload) =>
    window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {
      event: 'native-input-result',
      payload
    })
  const key = (el, code, extra = {}) =>
    el.dispatchEvent(
      new KeyboardEvent('keydown', { code, key: code, bubbles: true, cancelable: true, ...extra })
    )
  const type = (el, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value)
    el.dispatchEvent(new InputEvent('input', { data: value, bubbles: true }))
  }
  const waitFor = async (check, name) => {
    for (let i = 0; i < 100; i++) {
      if (check()) return
      await sleep(50)
    }
    throw Error(name)
  }
  async function test() {
    const info = await window.__TAURI_INTERNALS__.invoke('app_info')
    await sleep(500)
    field.focus()
    type(field, '中文输入')
    key(field, 'ArrowDown', { isComposing: true })
    if (document.activeElement !== field) throw Error('composition lost focus')
    key(field, 'KeyK', info.os === 'macos' ? { metaKey: true } : { ctrlKey: true })
    const box = () => document.querySelector('dialog[open] input[role="combobox"]')
    await waitFor(() => box() && document.activeElement === box(), 'quick switch did not open')
    if (key(box(), 'Tab', { shiftKey: true }) || document.activeElement !== box())
      throw Error('Tab escaped')
    type(box(), '切换')
    await sleep(150)
    if (box().value !== '切换') throw Error('missing text')
    key(box(), 'Escape')
    await waitFor(() => !box() && document.activeElement === field, 'focus was not restored')
    if (field.value !== '中文输入') throw Error('search text was lost')
  }
  test().then(
    () => send('ok'),
    (err) => send(String(err))
  )
})()
