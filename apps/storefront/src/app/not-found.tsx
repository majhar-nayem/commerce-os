import Link from "next/link";

export default function NotFound() {
  return (
    <div className="narrow">
      <h1>There is nothing here</h1>
      <p>The page may have moved, or the product may have left the shop.</p>
      <p>
        <Link href="/">See what is in the shop</Link>
      </p>
    </div>
  );
}
