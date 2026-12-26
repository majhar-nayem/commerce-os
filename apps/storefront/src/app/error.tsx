"use client";

export default function Failed() {
  return (
    <div className="narrow">
      <h1>The shop is not answering</h1>
      <p>This page could not be put together just now. Your bag is safe.</p>
      <button type="button" className="button" onClick={() => location.reload()}>
        Try again
      </button>
    </div>
  );
}
