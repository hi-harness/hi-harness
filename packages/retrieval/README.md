# Retrieval

Memory and Events share UTF-16 source spans, text windows, tokenization, cosine scoring and reciprocal rank contributions. Memory retains its SQLite keyword and vector readers, graph and time policies. Event passage search builds a bounded in-memory ranking on demand. It never promotes a source to Memory.

Callers must restrict the candidate set before ranking and check access and revision again when quoting. A model instance may reuse identical prepared inputs in a bounded, principal-scoped vector cache. Clear it when disposing of the model. The cache contains no original text and cannot authorize a read.

See [the request guide](../../docs/developers/request.md) for the tool flow and [integration tests](../../tests/events/event-passages.integration.test.mjs) for the reference, scope and fallback cases.
