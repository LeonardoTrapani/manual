import { Buffer } from "node:buffer";

// The Turn mark from brand/mark.svg, shared with the page header.
export const TURN_MARK =
  '<path fill-rule="evenodd" d="M2 5Q2 2 5 2H18C8 6 14 18 2 22Z M22 19Q22 22 19 22H6C16 18 10 6 22 2Z"/>';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="#F3EEE3">
  <rect width="24" height="24" rx="5" fill="#1B1916"/>
  ${TURN_MARK}
</svg>`;

// One 32 × 32 PNG rendered from the SVG above with resvg, wrapped in an ICO directory.
const ico = Buffer.from(
  "AAABAAEAICAAAAEAIAAYAwAAFgAAAIlQTkcNChoKAAAADUlIRFIAAAAgAAAAIAgGAAAAc3p69AAAAt9JREFUeJy1l0FsEkEUQP80qV6kx9KymOJJvXkwPRNRTzQt6ckeqF5oFBQTmih6YEksaGKjMa1JvSg0qSdDDV40rfbceBe9SBNB47HrRYmM/8/Asq7Sssz2JbB/ybL/zczunxkGFgKadqrBG0ngLAjAA+AqrAqMbw0eGshWq9+q0MIUODrqfdAEfh3DA4cx0L/Uv2cxlAJ+zfuQN3kSQ8HJE8fB4zmCkRq1+leo1eoYdRga8uA3gGEYWZTQmd8/EuS/m+/wN5E4t5ARRxUo8dLyCpTWy3gm0TQfJK7EIHQmCInkPGxvv4fBwwPHmN/nXeecTwJSerGmnHzz7Rakb+uwu2vgmWxx/HIMZqMzeCaJXpoTAtj/BaaNDnP8TSQmARVKL19B+lYGIwnds/B0RUhYMQXwwTQFxsdPQxEv7hd78rOhIOTu6P8kJzoCqOCGQKXyCaamL2Ak6dbyNq4LWG9ISTdel8WxG9brlQXooYtfTWEkyeeyEJkMY9QdVwUi0zPwofIRo97v4ZqAfex7aT3hmkD+3iIUivLVpUKz+aaM0f64JhA6P2GW2kR8TlS6XnBFwN791HrqhV5wRcDa/fTeO6mirgj02/2EsgDNdqFzYYwk1HrqhV5RFlh6/ERMtwSNO42/E5QFrN1P02z6Rgqj3lESsM961HrqBScoCfRTeu30LVBcfQ65u/cxktD19D+n9CVgGD9w7MPmUmu/6/fCsQAlj16MmV1Pcz0tOJy8elYcCVDy+LWU+Qciv6BDZGoCo/6wCXiruAsa+58AFZwELjbaLSdUkxOdB5ntMM03/Aw4zNoFqNgUV9fMMadup0UmLTZV+GsSo2V5IDASaPxsfiaB5UeLsIFLLKpy7UJD0CIjfXNeSKhAyWnPIFsPcmOCR/D7hnWPx5PB0GxxGyoy9FHFwPu2ExOMgdyaYSwgCc5BSBw07eSAmAKEGI5fTb21PR8DV2E7re25bt2e/wHHbcn/i2MDpwAAAABJRU5ErkJggg==",
  "base64",
);

export const faviconResponse = (path: "/favicon.svg" | "/favicon.ico", method: string) => {
  const vector = path === "/favicon.svg";
  const body = vector ? svg : ico;

  return new Response(method === "HEAD" ? null : body, {
    headers: {
      "Content-Type": vector ? "image/svg+xml" : "image/x-icon",
      "Cache-Control": "public, max-age=604800",
      "X-Content-Type-Options": "nosniff",
    },
  });
};
