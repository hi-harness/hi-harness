export function renderStatus(element, value) {
  element.textContent = JSON.stringify(value, null, 2);
}
