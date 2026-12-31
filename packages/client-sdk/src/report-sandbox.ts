// A srcdoc inherits every ancestor document policy. Give it a dedicated, unprivileged
// parent, so enabling inline scripts never changes the application script policy.
// The parent's frame-src also prevents a report navigating its own frame off-site.
const policy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
const head = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="viewport" content="width=device-width,initial-scale=1">`;

export function reportDocument(content: string) {
  // Deny WebRTC (outside connect-src) and native globals before any author script.
  return (
    head +
    `<script>
    for (const key of ['ReactNativeWebView','webkit','electron','Capacitor','RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection','RTCDataChannel']) {
      Reflect.defineProperty(window,key,{value:undefined,configurable:false,writable:false});
    }
    if (window.chrome) Reflect.defineProperty(window.chrome,'webview',{value:undefined,configurable:false,writable:false});
    addEventListener('click',e=>{if(e.target.closest?.('a,area'))e.preventDefault()},true);
  </script>` +
    content
  );
}

/** Web and desktop send only the report, never credentials or a URL. Native embeds it directly. */
export function reportShell(content?: string) {
  const srcdoc =
    content === undefined
      ? ''
      : ' srcdoc="' +
        reportDocument(content)
          .replaceAll('&', '&amp;')
          .replaceAll('"', '&quot;')
          .replaceAll('<', '&lt;') +
        '"';
  return (
    head +
    `<style>html,body,iframe{display:block;margin:0;width:100%;height:100%;border:0;background:white}</style>
    <iframe title="Report" sandbox="allow-scripts" referrerpolicy="no-referrer"${srcdoc}></iframe>` +
    (content === undefined
      ? `<script>
      addEventListener('message', function receive(event) {
        if (window === parent || event.source !== parent || typeof event.data !== 'string') return;
        removeEventListener('message', receive);
        document.querySelector('iframe').srcdoc = event.data;
      });
    </script>`
      : '')
  );
}
