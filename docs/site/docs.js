const sidebar = document.querySelector('.sidebar');
const menu = document.querySelector('.menu-btn');
const dialog = document.querySelector('dialog');
const query = dialog.querySelector('input');
const results = dialog.querySelector('.results');
const pages = Array.from(sidebar.querySelectorAll('a')).map((link) => ({
  title: link.textContent.trim(),
  url: link.getAttribute('href'),
  group:
    link.closest('details')?.querySelector('summary').textContent ||
    document.querySelector('.site-name').textContent,
}));
function toggleMenu(open) {
  sidebar.classList.toggle('show', open);
  menu.setAttribute('aria-expanded', String(open));
  const label = open ? menu.dataset.closeLabel : menu.dataset.openLabel;
  menu.querySelector('span').textContent = label;
  menu.setAttribute('aria-label', label);
}
menu.addEventListener('click', () => toggleMenu(!sidebar.classList.contains('show')));
function showResults() {
  const terms = query.value.toLowerCase().trim().split(/\s+/);
  const matches = pages.filter((page) =>
    terms.every((term) => (page.title + ' ' + page.group).toLowerCase().includes(term)),
  );
  results.replaceChildren();
  for (const page of matches) {
    const link = document.createElement('a');
    link.href = page.url;
    link.textContent = page.title;
    const group = document.createElement('small');
    group.textContent = page.group;
    link.append(group);
    results.append(link);
  }
  if (!matches.length) {
    const message = document.createElement('p');
    message.textContent = results.dataset.empty;
    results.append(message);
  }
}
function openSearch() {
  query.value = '';
  showResults();
  dialog.showModal();
  query.focus();
}
document.querySelector('.search-btn').addEventListener('click', openSearch);
query.addEventListener('input', showResults);
query.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') results.querySelector('a')?.click();
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    results.querySelector('a')?.focus();
  }
});
dialog.querySelector('button').addEventListener('click', () => dialog.close());
document.addEventListener('keydown', (event) => {
  if (event.key === '/' && !dialog.open && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    openSearch();
  }
  if (event.key === 'Escape' && !dialog.open && sidebar.classList.contains('show')) {
    toggleMenu(false);
    menu.focus();
  }
});
