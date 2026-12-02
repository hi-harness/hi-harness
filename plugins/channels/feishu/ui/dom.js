export function element(tag, className, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}
export function button(text, className, action) {
  const node = element('button', className, text);
  node.type = 'button';
  node.onclick = action;
  return node;
}
