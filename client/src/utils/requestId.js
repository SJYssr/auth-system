// Generate once per form submission intent, including on non-HTTPS intranet hosts.
export function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
}
