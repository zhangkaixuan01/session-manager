// Only for non-essential view preferences. Persistence of user data must surface errors.
export function readPreference(key: string) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function savePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Keep the current in-memory setting when storage is unavailable.
  }
}
