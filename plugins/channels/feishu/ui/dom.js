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

export function showFeedback(context, target, message, tone) {
  if (context.showFeedback) {
    target.textContent = '';
    context.showFeedback(target, message, tone);
  } else target.textContent = typeof message === 'function' ? message() : message;
}
