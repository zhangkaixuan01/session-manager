// Xterm stores literal RGB values in scrollback. Give the neutral editor
// surface a palette entry so even old prompts follow the current appearance.
// ANSI 236 already means #303030 on dark. Other slots keep xterm's defaults.
const editorGrey = 236
export const lightAgentPalette: string[] = []
lightAgentPalette[editorGrey - 16] = '#edf1f7'

function isEditorSurface(r: number, g: number, b: number) {
  // Claude uses 50/50/50 or 240/240/240. Codex tints its background based
  // on the terminal's startup color. Preserve colored code and diff blocks.
  const high = Math.max(r, g, b)
  const low = Math.min(r, g, b)
  return high - low <= 8 && ((low >= 40 && high <= 62) || (low >= 235 && high <= 248))
}

export function createAgentColors() {
  let pending = ''
  let editor = false

  function themeSgr(sequence: string, params: string) {
    if (!editor && !params.includes('48')) return sequence
    if (params === '' || params === '0' || params === '49') {
      editor = false
      return sequence
    }
    const fields = params.split(';')
    let surface = editor
    let ink = -1
    let changed = false
    for (let i = 0; i < fields.length; i++) {
      const key = Number(fields[i])
      if (key === 0 || (key >= 40 && key <= 47) || key === 49 || (key >= 100 && key <= 107)) {
        surface = false
      }
      // Consume whole color operands. A foreground RGB channel can itself be 48.
      if (key !== 38 && key !== 48 && key !== 58) continue
      const mode = fields[i + 1]
      const length = mode === '2' ? 5 : mode === '5' ? 3 : 0
      if (!length || i + length > fields.length) return sequence
      const first = Number(fields[i + 2])
      if (key === 48) {
        surface =
          mode === '2'
            ? isEditorSurface(first, Number(fields[i + 3]), Number(fields[i + 4]))
            : (first >= 235 && first <= 237) || first === 255
        if (surface) {
          fields.splice(i, length, '48', '5', String(editorGrey))
          changed = true
          i += 2
          continue
        }
      } else if (key === 38 && mode === '2') {
        const rgb = [first, Number(fields[i + 3]), Number(fields[i + 4])]
        if (Math.max(...rgb) <= 28 || Math.min(...rgb) >= 245) ink = i
      }
      i += length - 1
    }
    editor = surface
    // Codex sets foreground before background in one SGR. Claude sends
    // separate SGRs. Use the theme foreground without stripping dim/inverse.
    if (editor && ink !== -1) {
      fields.splice(ink, 5, '39')
      changed = true
    }
    return changed ? '\x1b[' + fields.join(';') + 'm' : sequence
  }

  return (text: string) => {
    // PTY reads and the UI's frame budget can both split a CSI sequence.
    // Keep just a bounded, unfinished prefix, never printable output.
    const chunk = pending + text
    pending = ''
    if (!chunk.includes('\x1b')) return chunk
    const tail = /\x1b(?:\[[0-9;]{0,128})?$/.exec(chunk)
    if (tail) pending = tail[0]
    const ready = tail ? chunk.slice(0, tail.index) : chunk
    return ready.replace(/\x1b\[([0-9;]{0,128})m/g, themeSgr)
  }
}
