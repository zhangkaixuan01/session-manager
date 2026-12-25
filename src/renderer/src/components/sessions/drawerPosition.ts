export function clampMenuCoords(
  anchorRect: { left: number; right: number; top: number; bottom: number },
  menuW: number,
  estH: number,
  alignLeft: boolean
): { x: number; y: number } {
  const rawX = alignLeft ? anchorRect.left : anchorRect.right - menuW
  const x = Math.max(8, Math.min(rawX, window.innerWidth - menuW - 8))
  const y =
    anchorRect.bottom + 4 + estH > window.innerHeight
      ? Math.max(8, anchorRect.top - estH - 4)
      : anchorRect.bottom + 4
  return { x, y }
}
