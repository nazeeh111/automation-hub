import React from 'react';

export default function WorkerResult({result}) {
  if (result == null) return null;
  const field = key => typeof result[key] === 'string' ? result[key] : null;
  const filename = field('filename');
  const text = field('content') ?? field('submittedText') ?? field('summary') ??
    (typeof result === 'string' ? result : null);
  const receipt = field('receiptId');
  return <section className="hub-evidence" aria-label="Recorded result">
    <h3>{filename || (receipt ? 'Recorded receipt' : 'Recorded result')}</h3>
    {text && <pre className="hub-item-result">{text.slice(0, 2000)}{text.length > 2000 && '…'}</pre>}
    {receipt && <p>The worker returned a receipt for this item.</p>}
    <details className="hub-disclosure">
      <summary>Result details</summary><pre className="hub-item-result">{JSON.stringify(result, null, 2)}</pre>
    </details>
  </section>;
}
