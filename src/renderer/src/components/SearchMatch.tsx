// Highlight plain text only. Escaping the query also keeps paths and code literal.
export function SearchMatch({ text, query }: { text: string; query: string }) {
  const term = query.trim()
  if (!term || term.length > text.length || term.length > 1024) return <>{text}</>
  const pattern = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts = text.split(new RegExp('(' + pattern + ')', 'iu'))
  return (
    <>
      {parts.map((part, i) =>
        i % 2 ? (
          <mark key={i} className="sm-match">
            {part}
          </mark>
        ) : part
      )}
    </>
  )
}
