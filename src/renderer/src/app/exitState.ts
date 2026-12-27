// One exit transaction is shared by window close, updates and incoming bot actions.
let active = false
export const exitInProgress = () => active
export function startExit() {
  if (active) throw new Error('工作区正在退出或更新')
  active = true
}
export function finishExit() {
  active = false
}
