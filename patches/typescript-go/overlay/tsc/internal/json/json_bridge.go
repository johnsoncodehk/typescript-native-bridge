//nolint:depguard
package json

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
)

func AllowInvalidUTF8(allow bool) json.Options {
	return jsontext.AllowInvalidUTF8(allow)
}
