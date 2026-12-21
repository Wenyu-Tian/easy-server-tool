/* Minimal EventToken.h shim for MinGW-w64 cross builds of WebView2.h.
 * Windows SDK ships EventToken.h (MIDL generated); MinGW-w64 headers only
 * forward-declare EventRegistrationToken. The layout is the documented
 * WinRT ABI struct { __int64 Value; }. */
#ifndef __eventtoken_h__
#define __eventtoken_h__
#include <stdint.h>
typedef struct EventRegistrationToken {
  int64_t Value;
} EventRegistrationToken;
#endif
