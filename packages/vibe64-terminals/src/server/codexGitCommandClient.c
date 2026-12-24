/*
 * The session's managed `git` as a native program: step for step what the Node wrapper codexGitCommandWrappers.js
 * writes does when it runs as `git`, without Node's start (most of every call's time). It finds the session's control
 * (environment, else controls/git.json beside it), sends the command to the editor over the control's Unix socket,
 * then runs real Git as the editor's local plan says, or prints the editor's own result. Every text and exit code is
 * the Node wrapper's; the wrapper tests run against both. C99 and POSIX only.
 *
 * buildCodexGitCommandClient writes codexGitCommandClient.h from the wrapper's own constants (the environment names
 * forwarded, the connection timeout, the answer's deadline, the control file and the refusals), so no list here is a
 * second copy.
 */
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "codexGitCommandClient.h"

#ifndef VIBE64_CLIENT_KEY
#define VIBE64_CLIENT_KEY "unversioned"
#endif

extern char **environ;

typedef struct { char *data; size_t len, cap; } Buf;

/* All of `bytes`, as Node's blocking stdout writes them: an output another process left non-blocking waits for room
 * rather than dropping the rest. */
static void write_all(int fd, const char *bytes, size_t n) {
  while (n > 0) {
    ssize_t written = write(fd, bytes, n);
    if (written < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) {
        struct pollfd room = { .fd = fd, .events = POLLOUT };
        poll(&room, 1, -1);
        continue;
      }
      return;
    }
    bytes += written;
    n -= (size_t)written;
  }
}

static void fail(const char *message) {
  write_all(2, message, strlen(message));
  write_all(2, "\n", 1);
  exit(1);
}

static void buf_add(Buf *b, const void *bytes, size_t n) {
  if (b->len + n + 1 > b->cap) {
    size_t cap = b->cap ? b->cap : 256;
    while (cap < b->len + n + 1) cap *= 2;
    char *data = realloc(b->data, cap);
    if (!data) fail("Codex git command wrapper ran out of memory.");
    b->data = data;
    b->cap = cap;
  }
  if (n) memcpy(b->data + b->len, bytes, n);
  b->len += n;
  b->data[b->len] = 0;
}
static void buf_str(Buf *b, const char *text) { buf_add(b, text, strlen(text)); }
static void buf_ch(Buf *b, char c) { buf_add(b, &c, 1); }
static char *buf_text(Buf *b) { buf_add(b, "", 0); return b->data; }

/* Node's error code for an errno, as its messages name them. */
static const char *errno_name(int code) {
#define NAME(e) { e, #e }
  static const struct { int code; const char *name; } names[] = {
    NAME(ENOENT), NAME(EACCES), NAME(ENOTDIR), NAME(ELOOP), NAME(ENAMETOOLONG), NAME(ECONNREFUSED),
    NAME(ECONNRESET), NAME(ENOTSOCK), NAME(ETIMEDOUT), NAME(EPIPE), NAME(EAGAIN), NAME(ENOEXEC), NAME(ETXTBSY),
    NAME(E2BIG), NAME(ENOMEM), NAME(EPERM), NAME(EISDIR), NAME(EIO), NAME(EMFILE), NAME(ENFILE), NAME(EINVAL),
    NAME(EBADF), NAME(EPROTOTYPE), NAME(ECONNABORTED), NAME(ENOBUFS)
  };
#undef NAME
  for (size_t i = 0; i < sizeof names / sizeof names[0]; i++) if (names[i].code == code) return names[i].name;
  return "UNKNOWN";
}

static void fail_parts(const char *before, const char *middle, const char *after) {
  Buf message = { 0 };
  buf_str(&message, before);
  buf_str(&message, middle);
  buf_str(&message, after);
  fail(message.data);
}

/* Text as Node reads it from bytes (argv, the environment, a file, a body): each invalid UTF-8 sequence becomes
 * U+FFFD, a maximal subpart at a time, as V8 decodes. */
static void utf8_clean(Buf *out, const char *text, size_t n) {
  const unsigned char *s = (const unsigned char *)text;
  size_t i = 0;
  while (i < n) {
    unsigned c = s[i], lo = 0x80, hi = 0xBF;
    size_t need = 0, j;
    if (c < 0x80) { buf_ch(out, (char)c); i++; continue; }
    if (c >= 0xC2 && c <= 0xDF) need = 1;
    else if (c >= 0xE0 && c <= 0xEF) { need = 2; if (c == 0xE0) lo = 0xA0; if (c == 0xED) hi = 0x9F; }
    else if (c >= 0xF0 && c <= 0xF4) { need = 3; if (c == 0xF0) lo = 0x90; if (c == 0xF4) hi = 0x8F; }
    for (j = 1; need && j <= need && i + j < n && s[i + j] >= lo && s[i + j] <= hi; j++) lo = 0x80, hi = 0xBF;
    if (need && j > need) buf_add(out, s + i, need + 1), i += need + 1;
    else buf_str(out, "\xEF\xBF\xBD"), i += j;
  }
}
static char *clean(const char *text) { Buf out = { 0 }; utf8_clean(&out, text, strlen(text)); return buf_text(&out); }

/* The length of the JavaScript whitespace (String.prototype.trim's) at s, 0 for none. */
static size_t js_space(const unsigned char *s) {
  if (*s == ' ' || (*s >= '\t' && *s <= '\r')) return 1;
  if (s[0] == 0xC2 && s[1] == 0xA0) return 2;
  if ((s[0] == 0xEF && s[1] == 0xBB && s[2] == 0xBF) || (s[0] == 0xE1 && s[1] == 0x9A && s[2] == 0x80)
      || (s[0] == 0xE3 && s[1] == 0x80 && s[2] == 0x80) || (s[0] == 0xE2 && s[1] == 0x81 && s[2] == 0x9F)) return 3;
  /* U+2000..U+200A, U+2028, U+2029 and U+202F: only those third bytes, so a string ending E2 80 never steps past its end. */
  if (s[0] == 0xE2 && s[1] == 0x80 && ((s[2] >= 0x80 && s[2] <= 0x8A) || s[2] == 0xA8 || s[2] == 0xA9 || s[2] == 0xAF)) {
    return 3;
  }
  return 0;
}
static char *js_trim(const char *text) {
  const unsigned char *s = (const unsigned char *)text, *end;
  size_t n;
  while ((n = js_space(s))) s += n;
  end = s;
  for (const unsigned char *at = s; *at;) {
    if ((n = js_space(at))) { at += n; continue; }
    end = ++at;
  }
  return strndup((const char *)s, end > s ? (size_t)(end - s) : 0);
}

/* Number.parseInt(text, base) for base 10 or 16: whether it gives a number, and the number. */
static int js_parse_int(const char *text, int base, long long *out) {
  const unsigned char *s = (const unsigned char *)text;
  long long value = 0;
  int sign = 1, digits = 0;
  for (size_t n; (n = js_space(s));) s += n;
  if (*s == '+' || *s == '-') sign = *s++ == '-' ? -1 : 1;
  if (base == 16 && s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) s += 2;
  for (;; s++, digits++) {
    int digit = *s >= '0' && *s <= '9' ? *s - '0' : base == 16 && *s >= 'a' && *s <= 'f' ? *s - 'a' + 10
      : base == 16 && *s >= 'A' && *s <= 'F' ? *s - 'A' + 10 : -1;
    if (digit < 0) break;
    value = value > (0x7fffffffffffffffLL - digit) / base ? 0x7fffffffffffffffLL : value * base + digit;
  }
  *out = sign * value;
  return digits > 0;
}

/* JSON values, as JSON.parse gives them: strings as UTF-8, numbers with their double, members in order. */
enum { J_NULL, J_FALSE, J_TRUE, J_NUM, J_STR, J_ARR, J_OBJ };
typedef struct Json {
  int type;
  char *text;          /* a string's bytes */
  size_t len;
  double number;
  size_t count;        /* an array's items, or an object's members with their keys */
  char **keys;
  struct Json *items;
} Json;
typedef struct { const char *at, *end; int depth; } Parser;

static void skip_ws(Parser *p) {
  while (p->at < p->end && (*p->at == ' ' || *p->at == '\t' || *p->at == '\n' || *p->at == '\r')) p->at++;
}

static int hex4(const char *s, unsigned *out) {
  long long value;
  for (int i = 0; i < 4; i++) if (!strchr("0123456789abcdefABCDEF", s[i]) || !s[i]) return 0;
  char digits[5] = { s[0], s[1], s[2], s[3], 0 };
  js_parse_int(digits, 16, &value);
  *out = (unsigned)value;
  return 1;
}

static void utf8_put(Buf *b, unsigned cp) {
  char bytes[4];
  if (cp < 0x80) { buf_ch(b, (char)cp); return; }
  if (cp < 0x800) { bytes[0] = (char)(0xC0 | cp >> 6); bytes[1] = (char)(0x80 | (cp & 0x3F)); buf_add(b, bytes, 2); return; }
  if (cp < 0x10000) {
    bytes[0] = (char)(0xE0 | cp >> 12); bytes[1] = (char)(0x80 | (cp >> 6 & 0x3F)); bytes[2] = (char)(0x80 | (cp & 0x3F));
    buf_add(b, bytes, 3);
    return;
  }
  bytes[0] = (char)(0xF0 | cp >> 18); bytes[1] = (char)(0x80 | (cp >> 12 & 0x3F));
  bytes[2] = (char)(0x80 | (cp >> 6 & 0x3F)); bytes[3] = (char)(0x80 | (cp & 0x3F));
  buf_add(b, bytes, 4);
}

/* A string at its opening quote; a lone surrogate escape becomes U+FFFD, as Node writes one out. */
static int parse_string(Parser *p, Buf *out) {
  for (p->at++; p->at < p->end;) {
    unsigned char c = (unsigned char)*p->at++;
    unsigned cp, low;
    if (c == '"') { buf_add(out, "", 0); return 1; }
    if (c < 0x20) return 0;
    if (c != '\\') { buf_ch(out, (char)c); continue; }
    if (p->at >= p->end) return 0;
    switch (c = (unsigned char)*p->at++) {
      case '"': case '\\': case '/': buf_ch(out, (char)c); break;
      case 'b': buf_ch(out, '\b'); break;
      case 'f': buf_ch(out, '\f'); break;
      case 'n': buf_ch(out, '\n'); break;
      case 'r': buf_ch(out, '\r'); break;
      case 't': buf_ch(out, '\t'); break;
      case 'u':
        if (p->end - p->at < 4 || !hex4(p->at, &cp)) return 0;
        p->at += 4;
        if (cp >= 0xD800 && cp <= 0xDBFF && p->end - p->at >= 6 && p->at[0] == '\\' && p->at[1] == 'u'
            && hex4(p->at + 2, &low) && low >= 0xDC00 && low <= 0xDFFF) {
          cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
          p->at += 6;
        } else if (cp >= 0xD800 && cp <= 0xDFFF) {
          cp = 0xFFFD;
        }
        utf8_put(out, cp);
        break;
      default: return 0;
    }
  }
  return 0;
}

static int is_digit(Parser *p) { return p->at < p->end && *p->at >= '0' && *p->at <= '9'; }

static int parse_value(Parser *p, Json *out);

/* Adds an item, or an object's member: a repeated key replaces the earlier value in its place, as JSON.parse does. */
static void json_add(Json *parent, char *key, Json value) {
  for (size_t i = 0; key && i < parent->count; i++) {
    if (!strcmp(parent->keys[i], key)) { parent->items[i] = value; return; }
  }
  parent->items = realloc(parent->items, (parent->count + 1) * sizeof *parent->items);
  parent->keys = realloc(parent->keys, (parent->count + 1) * sizeof *parent->keys);
  if (!parent->items || !parent->keys) fail("Codex git command wrapper ran out of memory.");
  parent->keys[parent->count] = key;
  parent->items[parent->count++] = value;
}

static int parse_container(Parser *p, Json *out, char close) {
  out->type = close == '}' ? J_OBJ : J_ARR;
  if (++p->depth > 1000) return 0;
  p->at++;
  skip_ws(p);
  if (p->at < p->end && *p->at == close) { p->at++; p->depth--; return 1; }
  for (;;) {
    Buf key = { 0 };
    Json value;
    skip_ws(p);
    if (close == '}') {
      if (p->at >= p->end || *p->at != '"' || !parse_string(p, &key)) return 0;
      skip_ws(p);
      if (p->at >= p->end || *p->at++ != ':') return 0;
    }
    if (!parse_value(p, &value)) return 0;
    json_add(out, close == '}' ? key.data : NULL, value);
    skip_ws(p);
    if (p->at < p->end && *p->at == ',') { p->at++; continue; }
    if (p->at < p->end && *p->at++ == close) { p->depth--; return 1; }
    return 0;
  }
}

static int parse_value(Parser *p, Json *out) {
  memset(out, 0, sizeof *out);
  skip_ws(p);
  if (p->at >= p->end) return 0;
  const char *start = p->at;
  size_t left = (size_t)(p->end - p->at);
  if (*p->at == '{') return parse_container(p, out, '}');
  if (*p->at == '[') return parse_container(p, out, ']');
  if (*p->at == '"') {
    Buf text = { 0 };
    if (!parse_string(p, &text)) return 0;
    out->type = J_STR, out->text = text.data, out->len = text.len;
    return 1;
  }
  if (left >= 4 && !strncmp(start, "null", 4)) { p->at += 4; out->type = J_NULL; return 1; }
  if (left >= 4 && !strncmp(start, "true", 4)) { p->at += 4; out->type = J_TRUE; return 1; }
  if (left >= 5 && !strncmp(start, "false", 5)) { p->at += 5; out->type = J_FALSE; return 1; }
  if (*p->at == '-') p->at++;
  if (!is_digit(p)) return 0;
  if (*p->at++ != '0') while (is_digit(p)) p->at++;
  if (p->at < p->end && *p->at == '.') {
    p->at++;
    if (!is_digit(p)) return 0;
    while (is_digit(p)) p->at++;
  }
  if (p->at < p->end && (*p->at == 'e' || *p->at == 'E')) {
    p->at++;
    if (p->at < p->end && (*p->at == '+' || *p->at == '-')) p->at++;
    if (!is_digit(p)) return 0;
    while (is_digit(p)) p->at++;
  }
  char *token = strndup(start, (size_t)(p->at - start));
  out->type = J_NUM;
  out->number = strtod(token, NULL);
  free(token);
  return 1;
}

/* JSON.parse(text): 1 with the value, 0 for text that is no JSON. */
static int json_parse(const char *text, size_t n, Json *out) {
  Parser p = { text, text + n, 0 };
  if (!parse_value(&p, out)) return 0;
  skip_ws(&p);
  return p.at == p.end;
}

static Json *json_get(Json *object, const char *key) {
  for (size_t i = 0; object && object->type == J_OBJ && i < object->count; i++) {
    if (!strcmp(object->keys[i], key)) return &object->items[i];
  }
  return NULL;
}

static int truthy(const Json *v) {
  if (!v) return 0;
  if (v->type == J_NUM) return v->number != 0;
  if (v->type == J_STR) return v->len > 0;
  return v->type == J_TRUE || v->type == J_ARR || v->type == J_OBJ;
}

static int is_string(const Json *v, const char *text) { return v && v->type == J_STR && !strcmp(v->text, text); }

/* A number as JavaScript writes it (Number.prototype.toString, JSON.stringify's "null" for no finite one). */
static void js_number(Buf *b, double d, int json) {
  char text[40], digits[24];
  int precision, k = 0, n;
  if (!isfinite(d)) { buf_str(b, json ? "null" : isnan(d) ? "NaN" : d > 0 ? "Infinity" : "-Infinity"); return; }
  if (d == 0) { buf_ch(b, '0'); return; }
  if (d < 0) buf_ch(b, '-'), d = -d;
  for (precision = 1; precision < 17; precision++) {
    snprintf(text, sizeof text, "%.*e", precision - 1, d);
    if (strtod(text, NULL) == d) break;
  }
  snprintf(text, sizeof text, "%.*e", precision - 1, d);
  const char *s = text;
  for (; *s != 'e'; s++) if (*s != '.') digits[k++] = *s;
  n = atoi(s + 1) + 1;
  if (k <= n && n <= 21) {
    buf_add(b, digits, (size_t)k);
    for (int i = k; i < n; i++) buf_ch(b, '0');
  } else if (0 < n && n <= 21) {
    buf_add(b, digits, (size_t)n), buf_ch(b, '.'), buf_add(b, digits + n, (size_t)(k - n));
  } else if (-6 < n && n <= 0) {
    buf_str(b, "0.");
    for (int i = 0; i < -n; i++) buf_ch(b, '0');
    buf_add(b, digits, (size_t)k);
  } else {
    buf_ch(b, digits[0]);
    if (k > 1) buf_ch(b, '.'), buf_add(b, digits + 1, (size_t)(k - 1));
    snprintf(text, sizeof text, "e%c%d", n - 1 < 0 ? '-' : '+', n - 1 < 0 ? 1 - n : n - 1);
    buf_str(b, text);
  }
}

/* String(value). */
static void js_string(Buf *b, const Json *v) {
  switch (v->type) {
    case J_STR: buf_add(b, v->text, v->len); break;
    case J_NUM: js_number(b, v->number, 0); break;
    case J_TRUE: buf_str(b, "true"); break;
    case J_FALSE: buf_str(b, "false"); break;
    case J_NULL: buf_str(b, "null"); break;
    case J_OBJ: buf_str(b, "[object Object]"); break;
    default:
      for (size_t i = 0; i < v->count; i++) {
        if (i) buf_ch(b, ',');
        if (v->items[i].type != J_NULL) js_string(b, &v->items[i]);
      }
  }
}
static char *string_of(const Json *v) { Buf b = { 0 }; js_string(&b, v); return buf_text(&b); }

/* A JSON string, escaped as JSON.stringify escapes it. */
static void json_quote(Buf *b, const char *text, size_t n) {
  Buf valid = { 0 };
  utf8_clean(&valid, text, n);
  buf_ch(b, '"');
  for (size_t i = 0; i < valid.len; i++) {
    unsigned char c = (unsigned char)valid.data[i];
    const char *escape = c == '"' ? "\\\"" : c == '\\' ? "\\\\" : c == '\b' ? "\\b" : c == '\f' ? "\\f"
      : c == '\n' ? "\\n" : c == '\r' ? "\\r" : c == '\t' ? "\\t" : NULL;
    char code[8];
    if (escape) buf_str(b, escape);
    else if (c < 0x20) snprintf(code, sizeof code, "\\u%04x", c), buf_str(b, code);
    else buf_ch(b, (char)c);
  }
  buf_ch(b, '"');
  free(valid.data);
}

/* Whether a key is an array index, which a JavaScript object lists first, in ascending order. */
static int array_index(const char *key, unsigned long long *index) {
  size_t n = strlen(key);
  if (!n || n > 10 || (key[0] == '0' && n > 1) || strspn(key, "0123456789") != n) return 0;
  *index = strtoull(key, NULL, 10);
  return *index <= 4294967294ULL;
}

/* JSON.stringify(value). */
static void json_stringify(Buf *b, const Json *v) {
  unsigned long long index, last = 0, best = 0;
  int any = 0;
  if (v->type == J_STR) { json_quote(b, v->text, v->len); return; }
  if (v->type == J_NUM) { js_number(b, v->number, 1); return; }
  if (v->type != J_ARR && v->type != J_OBJ) { js_string(b, v); return; }
  buf_ch(b, v->type == J_ARR ? '[' : '{');
  if (v->type == J_ARR) {
    for (size_t i = 0; i < v->count; i++) {
      if (i) buf_ch(b, ',');
      json_stringify(b, &v->items[i]);
    }
    buf_ch(b, ']');
    return;
  }
  for (int first = 1, pass = 0; pass < 2; pass++) {
    for (size_t i = 0, pick; i < v->count; i++) {
      pick = i;
      if (pass == 0) {   /* the next index key, ascending */
        pick = v->count;
        for (size_t j = 0; j < v->count; j++) {
          if (array_index(v->keys[j], &index) && (!any || index > last) && (pick == v->count || index < best)) {
            pick = j, best = index;
          }
        }
        if (pick == v->count) break;
        any = 1, last = best;
      } else if (array_index(v->keys[i], &index)) {
        continue;
      }
      if (!first) buf_ch(b, ',');
      first = 0;
      json_quote(b, v->keys[pick], strlen(v->keys[pick]));
      buf_ch(b, ':');
      json_stringify(b, &v->items[pick]);
    }
  }
  buf_ch(b, '}');
}

static const char BASE64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static void base64_encode(Buf *b, const unsigned char *s, size_t n) {
  for (size_t i = 0; i < n; i += 3) {
    unsigned v = (unsigned)s[i] << 16 | (i + 1 < n ? (unsigned)s[i + 1] << 8 : 0) | (i + 2 < n ? s[i + 2] : 0);
    char quad[4] = { BASE64[v >> 18], BASE64[v >> 12 & 63], i + 1 < n ? BASE64[v >> 6 & 63] : '=',
      i + 2 < n ? BASE64[v & 63] : '=' };
    buf_add(b, quad, 4);
  }
}

/* Buffer.from(text, "base64"): either alphabet, other characters skipped, ending at the first "=". */
static void base64_decode(Buf *b, const char *text) {
  unsigned value = 0;
  int bits = 0;
  for (const char *s = text; *s && *s != '='; s++) {
    const char *at = *s == '-' ? BASE64 + 62 : *s == '_' ? BASE64 + 63 : strchr(BASE64, *s);
    if (!at) continue;
    value = (value << 6 | (unsigned)(at - BASE64)) & 0xFFFFFF;
    if ((bits += 6) >= 8) bits -= 8, buf_ch(b, (char)(value >> bits & 0xFF));
  }
}

/* The editor's answer, from all the bytes of its HTTP response so far: 1 once it is whole (a Content-Length or
 * chunked body), or at once with whatever came with the head when it names no length. */
static int parse_response(const char *bytes, size_t n, Buf *body) {
  const char *split = NULL, *end = bytes + n, *transfer = "", *length = NULL;
  for (const char *s = bytes; s + 4 <= end && !split; s++) if (!memcmp(s, "\r\n\r\n", 4)) split = s;
  if (!split || split - bytes < 12 || memcmp(bytes, "HTTP/1.", 7) || (bytes[7] != '0' && bytes[7] != '1')
      || bytes[8] != ' ' || strspn(bytes + 9, "0123456789") < 3) return 0;
  char *head = strndup(bytes, (size_t)(split - bytes));
  for (char *line = strstr(head, "\r\n"), *next; line; line = next) {
    line += 2;
    if ((next = strstr(line, "\r\n"))) *next = 0;
    char *colon = strchr(line, ':');
    if (!colon) continue;
    *colon = 0;
    char *name = js_trim(line), *value = js_trim(colon + 1);
    for (char *c = name; *c; c++) if (*c >= 'A' && *c <= 'Z') *c = (char)(*c - 'A' + 'a');
    /* Later headers of one name win, as a Map built from them keeps the last. */
    if (!strcmp(name, "transfer-encoding")) transfer = value;
    if (!strcmp(name, "content-length")) length = value;
  }
  int chunked = 0;
  for (const char *s = transfer; *s && !chunked; s++) {
    chunked = !strncasecmp(s, "chunked", 7)
      && (s == transfer || !(s[-1] == '_' || (s[-1] >= '0' && s[-1] <= '9') || ((s[-1] | 32) >= 'a' && (s[-1] | 32) <= 'z')))
      && !(s[7] == '_' || (s[7] >= '0' && s[7] <= '9') || ((s[7] | 32) >= 'a' && (s[7] | 32) <= 'z'));
  }
  const char *at = split + 4;
  if (chunked) {
    for (;;) {
      const char *line_end = NULL;
      long long size;
      for (const char *s = at; s + 2 <= end && !line_end; s++) if (!memcmp(s, "\r\n", 2)) line_end = s;
      if (!line_end) return 0;
      char *size_text = strndup(at, (size_t)(line_end - at));
      int numeric = js_parse_int(size_text, 16, &size);
      free(size_text);
      /* The chunk, its line end and the next size line's start must have arrived; compared without adding to `size`,
       * which a bogus answer can make as large as a long long holds. */
      if (!numeric || size < 0 || size > (end - line_end) - 4) return 0;
      if (size == 0) return 1;
      buf_add(body, line_end + 2, (size_t)size);
      at = line_end + 2 + size + 2;
    }
  }
  if (length) {
    size_t wanted = strspn(length, "0123456789") == strlen(length) ? strtoull(length, NULL, 10) : 0;
    if ((size_t)(end - at) < wanted) return 0;
    end = at + wanted;
  }
  buf_add(body, at, (size_t)(end - at));
  return 1;
}

static void transport_lost(const char *code) {
  fail_parts("vibe64_codex_git_command_transport_lost: Managed Git command response was lost (", code,
    "). Its outcome is unknown. Check the result before retrying a write.");
}

/* A connection that failed before it was made: the control's own failures say it is unavailable; anything else is
 * reported as Node's connect error says it. */
static void connect_failed(int code, const char *socket_path) {
  const char *name = errno_name(code);
  if (code == ECONNREFUSED || code == ENOENT || code == ENOTSOCK || code == ETIMEDOUT) {
    fail_parts("vibe64_agent_control_unavailable: Managed Git control connection failed (", name,
      "). The requested command was not submitted. Reconnect the assistant.");
  }
  Buf message = { 0 };
  buf_str(&message, "connect ");
  buf_str(&message, name);
  buf_ch(&message, ' ');
  buf_str(&message, socket_path);
  fail(message.data);
}

static long long monotonic_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (long long)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

/* Waits until the connected socket is ready for `events`, or reports the answer lost once the deadline has passed. */
static void wait_ready(int fd, short events, long long deadline) {
  for (;;) {
    long long left = deadline - monotonic_ms();
    if (left <= 0) transport_lost("ETIMEDOUT");
    struct pollfd ready = { fd, events, 0 };
    int polled = poll(&ready, 1, left > 60000 ? 60000 : (int)left);
    if (polled > 0) return;
    if (polled < 0 && errno != EINTR) transport_lost(errno_name(errno));
  }
}

/* One request on the control's socket. Connecting has its own short deadline; once connected, the editor owns the
 * command's budget, and the answer's deadline, past that budget, only ends a wait on a stuck editor. */
static void request(const char *socket_path, const Buf *body, Buf *answer) {
  struct sockaddr_un address;
  int fd = socket(AF_UNIX, SOCK_STREAM, 0), error = 0;
  socklen_t error_size = sizeof error;
  if (fd < 0) connect_failed(errno, socket_path);
  memset(&address, 0, sizeof address);
  address.sun_family = AF_UNIX;
  if (strlen(socket_path) >= sizeof address.sun_path) connect_failed(ENAMETOOLONG, socket_path);
  memcpy(address.sun_path, socket_path, strlen(socket_path));
  fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
  int connected;
  while ((connected = connect(fd, (struct sockaddr *)&address, sizeof address)) < 0 && errno == EINTR) {}
  if (connected < 0 && errno != EINPROGRESS) connect_failed(errno, socket_path);
  if (connected < 0) {
    struct pollfd ready = { fd, POLLOUT, 0 };
    int polled;
    while ((polled = poll(&ready, 1, VIBE64_CONNECT_TIMEOUT_MS)) < 0 && errno == EINTR) {}
    if (polled == 0) connect_failed(ETIMEDOUT, socket_path);
    getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &error_size);
    if (error) connect_failed(error, socket_path);
  }
  /* Left non-blocking: every write and read waits through wait_ready, with what remains of the deadline. */
  long long deadline = monotonic_ms() + VIBE64_RESPONSE_DEADLINE_MS;

  /* Written, never shut down: the editor's server closes a connection whose client half-closed before it answered. */
  Buf message = { 0 };
  char length[32];
  snprintf(length, sizeof length, "%zu", body->len);
  buf_str(&message, "POST /codex-git-command/run HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n"
    "Content-Length: ");
  buf_str(&message, length);
  buf_str(&message, "\r\nConnection: close\r\n\r\n");
  buf_add(&message, body->data, body->len);
  for (size_t sent = 0; sent < message.len;) {
    ssize_t written = write(fd, message.data + sent, message.len - sent);
    if (written < 0 && errno == EINTR) continue;
    if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) { wait_ready(fd, POLLOUT, deadline); continue; }
    if (written < 0) transport_lost(errno_name(errno));
    sent += (size_t)written;
  }
  Buf bytes = { 0 };
  for (;;) {
    char chunk[65536];
    ssize_t got = read(fd, chunk, sizeof chunk);
    if (got < 0 && errno == EINTR) continue;
    if (got < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) { wait_ready(fd, POLLIN, deadline); continue; }
    if (got < 0) transport_lost(errno_name(errno));
    /* Closed before the answer was whole: a lost one, as Node's own client says it. */
    if (got == 0) transport_lost("ECONNRESET");
    buf_add(&bytes, chunk, (size_t)got);
    answer->len = 0;
    if (parse_response(bytes.data, bytes.len, answer)) break;
  }
  close(fd);
}

/* The environment Git runs with: the session's own, names removed and set in place as Node's object does. */
typedef struct { char **entries; size_t count; } Env;

static char **env_find(Env *env, const char *name) {
  size_t n = strlen(name);
  for (size_t i = 0; i < env->count; i++) {
    if (!strncmp(env->entries[i], name, n) && env->entries[i][n] == '=') return &env->entries[i];
  }
  return NULL;
}
static void env_unset(Env *env, const char *name) {
  char **entry = env_find(env, name);
  if (!entry) return;
  memmove(entry, entry + 1, (size_t)(env->entries + env->count - entry - 1) * sizeof *entry);
  env->count--;
}
static void env_set(Env *env, const char *name, const char *value) {
  Buf entry = { 0 };
  buf_str(&entry, name);
  buf_ch(&entry, '=');
  buf_str(&entry, value);
  char **existing = env_find(env, name);
  if (existing) { *existing = entry.data; return; }
  env->entries = realloc(env->entries, (env->count + 2) * sizeof *env->entries);
  if (!env->entries) fail("Codex git command wrapper ran out of memory.");
  env->entries[env->count++] = entry.data;
  env->entries[env->count] = NULL;
}
static const char *env_get(Env *env, const char *name) {
  char **entry = env_find(env, name);
  return entry ? *entry + strlen(name) + 1 : NULL;
}

static volatile pid_t git_child;
static void ignore_signal(int signal_number) { (void)signal_number; }
static void forward_signal(int signal_number) { if (git_child > 0) kill(git_child, signal_number); }
static void on_signal(int signal_number, void (*handler)(int)) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = handler;
  sigemptyset(&action.sa_mask);
  sigaction(signal_number, &action, NULL);
}

static void git_missing(int code) {
  fail_parts("vibe64_codex_git_command_git_missing: Git could not start (", errno_name(code), ").");
}

/* Real Git, as the editor's answer says: its binary, with the shell's environment, those names removed and set, and
 * the answer's config after the shell's own GIT_CONFIG_COUNT entries. Without input it takes this process's place, so
 * its stdin, stdout, terminal, signals and exit code are the session's own; with the input already read it runs as a
 * child fed through a pipe. */
static void run_real_git(Json *plan, char **args, int argc, const Buf *input) {
  Json *git_value = json_get(plan, "git"), *unset = json_get(plan, "unset"), *set = json_get(plan, "env");
  Json *config = json_get(plan, "config");
  const char *git = truthy(git_value) ? string_of(git_value) : "";
  if (git[0] != '/') {
    fail("vibe64_codex_git_command_response_invalid: Managed Git returned no Git program. The requested command was "
      "not submitted.");
  }
  Env env = { NULL, 0 };
  for (char **entry = environ; *entry; entry++) {
    char *text = clean(*entry), *equals = strchr(text, '=');
    if (!equals) continue;
    *equals = 0;
    env_set(&env, text, equals + 1);
  }
  for (size_t i = 0; unset && unset->type == J_ARR && i < unset->count; i++) env_unset(&env, string_of(&unset->items[i]));
  for (size_t i = 0; set && set->type == J_OBJ && i < set->count; i++) env_set(&env, set->keys[i], string_of(&set->items[i]));
  if (config && config->type == J_ARR && config->count) {
    long long count = 0;
    const char *given = env_get(&env, "GIT_CONFIG_COUNT");
    if (!js_parse_int(given ? given : "", 10, &count) || count < 0) count = 0;
    for (size_t i = 0; i < config->count; i++, count++) {
      Json *pair = &config->items[i];
      char name[48];
      if (pair->type != J_ARR) continue;
      snprintf(name, sizeof name, "GIT_CONFIG_KEY_%lld", count);
      env_set(&env, name, pair->count > 0 ? string_of(&pair->items[0]) : "undefined");
      snprintf(name, sizeof name, "GIT_CONFIG_VALUE_%lld", count);
      env_set(&env, name, pair->count > 1 ? string_of(&pair->items[1]) : "undefined");
    }
    char text[24];
    snprintf(text, sizeof text, "%lld", count);
    env_set(&env, "GIT_CONFIG_COUNT", text);
  }
  /* A commit, merge or rebase that would open an editor with no terminal to answer it ends at once. */
  const char *editor = env_get(&env, "GIT_EDITOR");
  if (!isatty(0) && (!editor || !*editor)) env_set(&env, "GIT_EDITOR", ":");
  char **argv = calloc((size_t)argc + 2, sizeof *argv);
  if (!argv) fail("Codex git command wrapper ran out of memory.");
  argv[0] = "git";
  for (int i = 0; i < argc; i++) argv[i + 1] = args[i];
  if (!input) {
    execve(git, argv, env.entries);
    git_missing(errno);
  }

  /* A terminal sends Ctrl-C and Ctrl-\ to Git as well; anything else that stops this process stops Git. */
  int feed[2], started[2], code = 0, status;
  if (pipe(feed) < 0 || pipe(started) < 0) git_missing(errno);
  fcntl(started[1], F_SETFD, FD_CLOEXEC);
  fcntl(feed[1], F_SETFD, FD_CLOEXEC);
  on_signal(SIGINT, ignore_signal);
  on_signal(SIGQUIT, ignore_signal);
  on_signal(SIGHUP, forward_signal);
  on_signal(SIGTERM, forward_signal);
  pid_t child = fork();
  if (child < 0) git_missing(errno);
  if (child == 0) {
    int signals[] = { SIGINT, SIGQUIT, SIGHUP, SIGTERM, SIGPIPE, SIGXFSZ };
    for (size_t i = 0; i < sizeof signals / sizeof signals[0]; i++) signal(signals[i], SIG_DFL);
    dup2(feed[0], 0);
    close(feed[0]);
    close(started[0]);
    execve(git, argv, env.entries);
    code = errno;
    write_all(started[1], (const char *)&code, sizeof code);
    _exit(127);
  }
  git_child = child;
  close(feed[0]);
  close(started[1]);
  ssize_t got;
  while ((got = read(started[0], &code, sizeof code)) < 0 && errno == EINTR) {}
  if (got == (ssize_t)sizeof code) {
    while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
    git_missing(code);
  }
  write_all(feed[1], input->data, input->len);
  close(feed[1]);
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
  if (WIFSIGNALED(status)) {
    /* Git's signal is this process's: a handler of ours is removed first; one Node ignores leaves it at 0. */
    int signal_number = WTERMSIG(status);
    if (signal_number == SIGINT || signal_number == SIGQUIT || signal_number == SIGHUP || signal_number == SIGTERM) {
      signal(signal_number, SIG_DFL);
    }
    raise(signal_number);
    exit(0);
  }
  exit(WIFEXITED(status) ? WEXITSTATUS(status) : 1);
}

/* The editor's own result: its output, then what a platform failure or timeout needs said, and its exit code. */
static void print_result(Json *payload) {
  Json *ok = json_get(payload, "ok"), *code = json_get(payload, "code"), *error = json_get(payload, "error");
  Json *out = json_get(payload, "stdout"), *err = json_get(payload, "stderr");
  Json *diagnostic = json_get(payload, "diagnostic"), *exit_code = json_get(payload, "exitCode");
  int base64 = is_string(json_get(payload, "outputEncoding"), "base64");
  Json *streams[2] = { out, err };
  for (int i = 0; i < 2; i++) {
    if (!truthy(streams[i])) continue;
    Buf bytes = { 0 };
    if (base64) base64_decode(&bytes, string_of(streams[i]));
    else js_string(&bytes, streams[i]);
    write_all(i + 1, bytes.data ? bytes.data : "", bytes.len);
  }
  int timed_out = json_get(payload, "timedOut") && json_get(payload, "timedOut")->type == J_TRUE;
  int platform_failure = ok->type == J_FALSE && (timed_out || !is_string(code, "vibe64_codex_git_command_failed"));
  Buf message = { 0 };
  if (timed_out) {
    buf_str(&message, truthy(code) ? string_of(code) : "vibe64_codex_git_command_timed_out");
    buf_str(&message, ": ");
    buf_str(&message, truthy(error) ? string_of(error) : "Managed Git command timed out.");
    buf_ch(&message, '\n');
  } else if (platform_failure && !truthy(err) && truthy(error)) {
    if (truthy(code)) buf_str(&message, string_of(code)), buf_str(&message, ": ");
    buf_str(&message, string_of(error));
    buf_ch(&message, '\n');
  }
  if (platform_failure) {
    if (truthy(diagnostic)) {
      buf_str(&message, "Managed Git diagnostic: ");
      json_stringify(&message, diagnostic);
      buf_ch(&message, '\n');
    }
    Json *submitted = json_get(diagnostic, "commandSubmitted");
    if (submitted && submitted->type == J_FALSE) buf_str(&message, "The requested command was not submitted.\n");
    else if (timed_out) buf_str(&message, "The command's effects are unconfirmed. Check the result before retrying a write.\n");
    buf_str(&message, "Before you report it or repeat a write: vibe64-helper spec managed-git\n");
  }
  write_all(2, message.data ? message.data : "", message.len);
  double number = exit_code && exit_code->type == J_NUM ? exit_code->number : 0.5;
  if (number > -9e18 && number < 9e18 && number == (double)(long long)number) exit((int)((long long)number & 0xFF));
  exit(ok->type == J_FALSE ? 1 : 0);
}

/* The control identity's fields from the control file beside this program, when the file names all of them. */
static int file_identity(const char *argv0, char *fields[4]) {
  static const char *names[4] = { "socketPath", "sessionId", "token", "generationId" };
  char self[4096];
  ssize_t n = readlink("/proc/self/exe", self, sizeof self - 1);
  if (n > 0) self[n] = 0;
  else if (strchr(argv0, '/') && strlen(argv0) < sizeof self) strcpy(self, argv0);
  else return 0;
  Buf file_path = { 0 }, text = { 0 };
  buf_add(&file_path, self, (size_t)(strrchr(self, '/') - self + 1));
  buf_str(&file_path, VIBE64_CONTROL_FILE);
  int fd = open(file_path.data, O_RDONLY);
  if (fd < 0) return 0;
  char chunk[4096];
  for (ssize_t got; (got = read(fd, chunk, sizeof chunk)) != 0;) {
    if (got < 0 && errno == EINTR) continue;
    if (got < 0) { close(fd); return 0; }
    buf_add(&text, chunk, (size_t)got);
  }
  close(fd);
  Buf valid = { 0 };
  Json saved;
  utf8_clean(&valid, text.data ? text.data : "", text.len);
  if (!json_parse(valid.data ? valid.data : "", valid.len, &saved)) return 0;
  for (int i = 0; i < 4; i++) {
    Json *field = json_get(&saved, names[i]);
    if (!field || field->type != J_STR || !*js_trim(field->text)) return 0;
  }
  for (int i = 0; i < 4; i++) fields[i] = json_get(&saved, names[i])->text;
  return 1;
}

int main(int argc, char **argv) {
  static const char *suffixes[4] = { "_SOCKET", "_SESSION_ID", "_TOKEN", "_GENERATION" };
  static const char *request_env[] = { VIBE64_REQUEST_ENV_NAMES, NULL };
  if (argc == 2 && !strcmp(argv[1], "--vibe64-client-version")) {
    write_all(1, VIBE64_CLIENT_KEY "\n", strlen(VIBE64_CLIENT_KEY "\n"));
    return 0;
  }
  /* As Node runs: SIGPIPE and SIGXFSZ ignored, which Git it execs keeps. */
  signal(SIGPIPE, SIG_IGN);
  signal(SIGXFSZ, SIG_IGN);
  const char *name = strrchr(argv[0], '/') ? strrchr(argv[0], '/') + 1 : argv[0];
  if (strcmp(clean(name), "git")) fail(VIBE64_UNSUPPORTED_COMMAND);

  /* The identity the environment names when it names all of it, else the control file's. */
  char *identity[4];
  int complete = 1;
  for (int i = 0; i < 4; i++) {
    Buf variable = { 0 };
    buf_str(&variable, VIBE64_ENV_PREFIX);
    buf_str(&variable, suffixes[i]);
    const char *value = getenv(variable.data);
    identity[i] = js_trim(clean(value ? value : ""));
    complete = complete && *identity[i];
  }
  if (!complete) file_identity(argv[0], identity);
  if (!*identity[0] || !*identity[1] || !*identity[2] || !*identity[3]) fail(VIBE64_IDENTITY_UNAVAILABLE);
  long long parent;
  const char *no_stdin = getenv(VIBE64_ENV_PREFIX "_NO_STDIN_PARENT_PID");
  int own_shell = js_parse_int(no_stdin ? no_stdin : "", 10, &parent) && parent == (long long)getppid();

  /* The agent's own shell keeps a stdin nobody closes, so a command it starts directly reads none; otherwise only
   * fetch --stdin reads a pipe or file given as stdin, whole, before the editor is asked. */
  char **args = calloc((size_t)argc + 1, sizeof *args);
  int fetch = 0, takes_stdin = 0;
  struct stat entry;
  Buf input = { 0 };
  if (!args) fail("Codex git command wrapper ran out of memory.");
  for (int i = 1; i < argc; i++) {
    args[i - 1] = clean(argv[i]);
    fetch = fetch || !strcmp(args[i - 1], "fetch");
    takes_stdin = takes_stdin || !strcmp(args[i - 1], "--stdin");
  }
  int piped = !own_shell && fstat(0, &entry) == 0
    && (S_ISREG(entry.st_mode) || S_ISFIFO(entry.st_mode) || S_ISSOCK(entry.st_mode));
  int has_input = piped && fetch && takes_stdin;
  for (char chunk[65536]; has_input;) {
    ssize_t got = read(0, chunk, sizeof chunk);
    struct pollfd readable = { 0, POLLIN, 0 };
    if (got > 0) buf_add(&input, chunk, (size_t)got);
    else if (got == 0) break;
    else if (errno == EAGAIN) poll(&readable, 1, -1);
    else if (errno != EINTR) fail_parts("Reading stdin failed (", errno_name(errno), ").");
  }

  Buf cwd = { 0 };
  for (size_t size = 4096;; size *= 2) {
    char *path = malloc(size);
    if (path && getcwd(path, size)) { cwd.data = clean(path); cwd.len = strlen(cwd.data); free(path); break; }
    if (!path || errno != ERANGE) fail_parts("process.cwd failed (", errno_name(errno), ").");
    free(path);
  }

  /* The request: the command, where it runs, the environment names the editor decides by, and the identity. */
  Buf body = { 0 };
  buf_str(&body, "{\"args\":[");
  for (int i = 0; i < argc - 1; i++) {
    if (i) buf_ch(&body, ',');
    json_quote(&body, args[i], strlen(args[i]));
  }
  buf_str(&body, "],\"command\":\"git\",\"cwd\":");
  json_quote(&body, cwd.data, cwd.len);
  buf_str(&body, ",\"env\":{");
  for (int i = 0, first = 1; request_env[i]; i++) {
    const char *value = getenv(request_env[i]);
    if (!value) continue;
    if (!first) buf_ch(&body, ',');
    first = 0;
    json_quote(&body, request_env[i], strlen(request_env[i]));
    buf_ch(&body, ':');
    json_quote(&body, value, strlen(value));
  }
  buf_str(&body, "},\"generationId\":");
  json_quote(&body, identity[3], strlen(identity[3]));
  buf_str(&body, ",\"inputBase64\":\"");
  base64_encode(&body, (const unsigned char *)input.data, input.len);
  buf_str(&body, "\",\"runsLocally\":true,\"sessionId\":");
  json_quote(&body, identity[1], strlen(identity[1]));
  buf_str(&body, ",\"token\":");
  json_quote(&body, identity[2], strlen(identity[2]));
  buf_ch(&body, '}');

  Buf answer = { 0 }, text = { 0 };
  Json payload;
  request(identity[0], &body, &answer);
  utf8_clean(&text, answer.data ? answer.data : "", answer.len);
  if (!json_parse(text.len ? text.data : "{}", text.len ? text.len : 2, &payload)) {
    fail("vibe64_codex_git_command_response_invalid: Managed Git returned an unreadable response. Its outcome is "
      "unknown. Check the result before retrying a write.");
  }
  Json *ok = json_get(&payload, "ok");
  if (!ok || (ok->type != J_TRUE && ok->type != J_FALSE)) {
    fail("vibe64_codex_git_command_response_invalid: Managed Git returned an incomplete response. Its outcome is "
      "unknown. Check the result before retrying a write.");
  }
  Json *plan = json_get(&payload, "local");
  if (ok->type == J_TRUE && truthy(plan)) run_real_git(plan, args, argc - 1, has_input ? &input : NULL);
  print_result(&payload);
  return 0;
}
