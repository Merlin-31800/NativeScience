const args = { query: '蓝鲸 A+B & C', maxResults: 2 }
const html = ['Whale &amp; <b>Sea</b>', 'Ocean &#39;Lab&#39;', 'Extra']
  .map(
    (title, i) =>
      '<a class="result__a" href="/l/?uddg=https%3A%2F%2Ffixture.invalid%2F' +
      (i + 1) +
      '">' +
      title +
      '</a>',
  )
  .join('\n')
module.exports = { args, html }
