# API limits

The public API allows 600 requests per minute per key. The bulk import endpoint takes 10 files per minute. Over the limit, a client gets status 429 with a Retry-After header and should slow down.
