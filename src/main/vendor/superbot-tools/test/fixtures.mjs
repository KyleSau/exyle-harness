// Synthetic engine responses used by the unit tests. They mirror the markup
// and feed shapes each engine returns, without depending on the live network.

export const bingRss = `<?xml version="1.0" encoding="utf-8" ?>
<rss version="2.0"><channel><title>Bing: test query</title><link>http://www.bing.com/search?q=test</link>
<item>
  <title>Example &amp; Co</title>
  <link>https://example.com/a?x=1&amp;y=2</link>
  <description>First &lt;b&gt;result&lt;/b&gt; here</description>
  <pubDate>Mon, 15 Dec 2026 12:00:00 GMT</pubDate>
</item>
<item>
  <title>Second Result</title>
  <link>https://example.org/b</link>
  <description>Second snippet</description>
  <pubDate>Tue, 16 Dec 2026 08:00:00 GMT</pubDate>
</item>
<item>
  <title>No link here</title>
  <description>Should be skipped</description>
</item>
</channel></rss>`;

export const gnewsRss = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>"test" - Google News</title>
<item>
  <title>Big Story - The Verge</title>
  <link>https://news.google.com/rss/articles/CBMi123</link>
  <guid isPermaLink="false">CBMi123</guid>
  <pubDate>Mon, 15 Dec 2026 12:00:00 GMT</pubDate>
  <description>&lt;a href="https://news.google.com/rss/articles/CBMi123"&gt;Big Story&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;The Verge&lt;/font&gt;</description>
  <source url="https://www.theverge.com">The Verge</source>
</item>
<item>
  <title>Another Headline</title>
  <link>https://news.google.com/rss/articles/CBMi456</link>
  <pubDate>Tue, 16 Dec 2026 09:30:00 GMT</pubDate>
  <source url="https://www.example.com">Example News</source>
</item>
</channel></rss>`;

export const bingNewsRss = `<?xml version="1.0" encoding="utf-8" ?>
<rss version="2.0" xmlns:News="https://www.bing.com/news/search?format=rss&amp;q=test"><channel><title>test - BingNews</title>
<item>
  <title>Bing News Item</title>
  <link>https://news.example.com/story</link>
  <description>News snippet from Bing</description>
  <pubDate>Mon, 15 Dec 2026 11:00:00 GMT</pubDate>
</item>
</channel></rss>`;

export const ddgHtml = `<html><body>
<div class="result results_links results_links_deep web-result ">
  <div class="links_main links_deep result__body">
    <h2 class="result__title">
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpath%3Fa%3D1%26b%3D2&amp;rut=abc">Example <b>Title</b></a>
    </h2>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpath">Snippet &amp; text for example</a>
  </div>
</div>
<div class="result results_links results_links_deep web-result ">
  <div class="links_main links_deep result__body">
    <h2 class="result__title">
      <a rel="nofollow" class="result__a" href="https://direct.example.org/page">Direct One</a>
    </h2>
    <div class="result__snippet">Second <b>snippet</b> here</div>
  </div>
</div>
</body></html>`;

export const ddgLite = `<html><body><table>
<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flite.example.com%2Fx&amp;rut=zz" class='result-link'>Lite Result</a></td></tr>
<tr><td class='result-snippet'>Lite snippet text</td></tr>
<tr><td><a rel="nofollow" href="https://lite2.example.com/y" class="result-link">Second Lite</a></td></tr>
<tr><td class='result-snippet'>Second lite snippet</td></tr>
</table></body></html>`;

export const braveHtml = `<html><body>
<div class="snippet " data-type="web" id="snippet-1">
  <a href="https://brave.example.com/article" class="h">
    <div class="title ">Brave Result Title</div>
  </a>
  <div class="snippet-description">Brave snippet description.</div>
</div>
<div class="snippet " data-type="web" id="snippet-2">
  <a href="https://brave.example.com/second">Second</a>
  <div class="title">Second Brave Title</div>
  <p>Second description</p>
</div>
</body></html>`;

export const yahooHtml = `<html><body>
<div class="algo algo-sr sr">
  <div class="compTitle"><a href="https://r.search.yahoo.com/_ylt=abc/RV=2/RE=123/RO=10/RU=https%3a%2f%2fyahoo.example.com%2fstory/RK=2/RS=xyz-" class="d-ib">Yahoo Result <b>One</b></a></div>
  <div class="compText aAbs"><p>Yahoo snippet text.</p></div>
</div>
<div class="algo algo-sr sr">
  <h3><a href="https://direct.example.com/page">Direct Yahoo</a></h3>
  <p>Direct snippet</p>
</div>
</body></html>`;

export const garbageHtml = '<html><head><title>Nothing here</title></head><body><p>No results markup.</p></body></html>';

export function makeRss(items) {
  const body = items
    .map((it) => '<item><title>' + it.title + '</title><link>' + it.url + '</link><description>' + (it.snippet || '') + '</description></item>')
    .join('');
  return '<?xml version="1.0"?><rss version="2.0"><channel>' + body + '</channel></rss>';
}
