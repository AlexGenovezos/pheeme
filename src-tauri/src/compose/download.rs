//! A file dragged in from a web browser as a link (an image or a link to a file on a page),
//! downloaded to be attached. The browser hands over only the address, so Pheeme fetches it
//! itself, without the browser's cookies: a file behind a sign-in can't be had this way. Like
//! every address that comes from someone else, only the internet is reached, never this computer
//! or the local network.

use super::MAX_ATTACHMENT_BYTES;
use crate::mail::MailError;
use crate::support::image_probe::{is_public, public_only};
use percent_encoding::percent_decode_str;
use reqwest::header::{CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE};
use std::sync::OnceLock;
use std::time::Duration;

/// A downloaded file, ready to stage.
#[derive(Debug)]
pub struct Downloaded {
    pub filename: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

fn invalid(message: &str) -> MailError {
    MailError::Invalid(message.to_owned())
}

fn too_large() -> MailError {
    invalid("Attachments can add up to 25 MB at most.")
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        public_only(crate::http::client_builder())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(120))
            .user_agent(concat!("pheeme/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("reqwest client builds")
    })
}

/// Download `url` (http or https, on the internet) to attach it. A web page is refused: the link
/// was to a page, not a file.
pub async fn download(url: &str) -> Result<Downloaded, MailError> {
    if reqwest::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
        && !is_public(url)
    {
        return Err(invalid(
            "Pheeme only downloads files from the internet, not from this computer or your local network. Save it from your browser, then attach it.",
        ));
    }
    fetch(client(), url).await
}

/// [`download`] with any client (the tests' reach a local server).
async fn fetch(client: &reqwest::Client, url: &str) -> Result<Downloaded, MailError> {
    let parsed = reqwest::Url::parse(url).map_err(|_| invalid("That link couldn't be read."))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(invalid("Only files from the web can be dropped as links."));
    }
    let mut response = client
        .get(parsed.clone())
        .send()
        .await
        .map_err(|_| invalid("Pheeme couldn't download that file."))?;
    if !response.status().is_success() {
        return Err(MailError::Invalid(format!(
            "Pheeme couldn't download that file (the site answered {}). Save it from your browser, then attach it.",
            response.status().as_u16()
        )));
    }
    let header = |name| {
        response
            .headers()
            .get(name)
            .and_then(|v: &reqwest::header::HeaderValue| v.to_str().ok())
            .map(str::to_owned)
    };
    let content_type = header(CONTENT_TYPE);
    let disposition = header(CONTENT_DISPOSITION);
    if header(CONTENT_LENGTH)
        .and_then(|n| n.trim().parse::<u64>().ok())
        .is_some_and(|n| n > MAX_ATTACHMENT_BYTES)
    {
        return Err(too_large());
    }
    let mime_type = content_type
        .as_deref()
        .and_then(|t| t.parse::<mime_guess::mime::Mime>().ok())
        .map(|m| m.essence_str().to_ascii_lowercase());
    if mime_type.as_deref() == Some("text/html") {
        return Err(invalid(
            "That link is to a web page, not a file. Drag the file itself, or save it from your browser and attach it.",
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| invalid("Pheeme couldn't download that file."))?
    {
        if (bytes.len() + chunk.len()) as u64 > MAX_ATTACHMENT_BYTES {
            return Err(too_large());
        }
        bytes.extend_from_slice(&chunk);
    }
    // The address after any redirect names the file best.
    let path = response.url().path().to_owned();
    let name = disposition
        .as_deref()
        .and_then(disposition_file_name)
        .or_else(|| path_file_name(&path));
    let mime_type = mime_type
        .filter(|m| m != "application/octet-stream")
        .or_else(|| {
            name.as_deref()
                .and_then(|n| mime_guess::from_path(n).first())
                .map(|m| m.essence_str().to_owned())
        })
        .unwrap_or_else(|| "application/octet-stream".to_owned());
    Ok(Downloaded {
        filename: with_extension(name.unwrap_or_else(|| "download".to_owned()), &mime_type),
        mime_type,
        bytes,
    })
}

/// The file name a `Content-Disposition` header gives: `filename*` (RFC 5987, UTF-8) over
/// `filename`, unless its text can't be read.
pub fn disposition_file_name(header: &str) -> Option<String> {
    let mut plain = None;
    // A `;` inside a quoted name doesn't end it.
    let (mut quoted, mut escaped) = (false, false);
    let parts = header.split(|c| {
        match c {
            _ if escaped => escaped = false,
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            _ => {}
        }
        c == ';' && !quoted
    });
    for part in parts.map(str::trim) {
        let Some((key, value)) = part.split_once('=') else {
            continue;
        };
        let value = value.trim();
        match key.trim().to_ascii_lowercase().as_str() {
            "filename*" => {
                // charset'language'percent-encoded
                let name = value
                    .splitn(3, '\'')
                    .nth(2)
                    .and_then(|encoded| percent_decode_str(encoded).decode_utf8().ok());
                if let Some(name) = name.filter(|name| !name.trim().is_empty()) {
                    return Some(name.into_owned());
                }
            }
            "filename" => {
                let inner = value.strip_prefix('"').and_then(|v| v.strip_suffix('"'));
                // Other backslashes stay: some servers send a whole Windows path, unescaped.
                let name = inner.unwrap_or(value).replace("\\\"", "\"");
                if !name.trim().is_empty() {
                    plain = Some(name);
                }
            }
            _ => {}
        }
    }
    plain
}

/// The last segment of a URL path, percent-decoded, if there is one.
pub fn path_file_name(path: &str) -> Option<String> {
    let last = path.rsplit('/').next()?;
    let name = percent_decode_str(last).decode_utf8_lossy();
    (!name.trim().is_empty()).then(|| name.into_owned())
}

/// `name`, with an extension for `mime_type` when it has none (an image served from
/// `/photo?id=3` is still a `.jpg` to whoever opens it).
pub fn with_extension(name: String, mime_type: &str) -> String {
    if name
        .rsplit_once('.')
        .is_some_and(|(stem, ext)| !stem.is_empty() && !ext.is_empty() && ext.len() <= 5)
    {
        return name;
    }
    // mime_guess lists extensions alphabetically (`.jfif` before `.jpg`); the usual one for the
    // common types.
    let ext = match mime_type {
        "image/jpeg" => Some("jpg"),
        "image/svg+xml" => Some("svg"),
        "image/tiff" => Some("tiff"),
        "text/plain" => Some("txt"),
        _ => mime_guess::get_mime_extensions_str(mime_type).and_then(|exts| exts.first().copied()),
    };
    match ext {
        Some(ext) => format!("{name}.{ext}"),
        None => name,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    /// A client that may reach the tests' local server.
    async fn local(url: &str) -> Result<Downloaded, MailError> {
        fetch(&crate::http::client(), url).await
    }

    #[test]
    fn disposition_names() {
        assert_eq!(
            disposition_file_name(r#"attachment; filename="report.pdf""#).as_deref(),
            Some("report.pdf")
        );
        assert_eq!(
            disposition_file_name(
                r#"attachment; filename="fallback.pdf"; filename*=UTF-8''%CE%B1%CF%81%CF%87%CE%B5%CE%AF%CE%BF.pdf"#
            )
            .as_deref(),
            Some("αρχείο.pdf")
        );
        assert_eq!(
            disposition_file_name(r#"attachment; filename="Q1; \"v2\".pdf"; size=3"#).as_deref(),
            Some(r#"Q1; "v2".pdf"#)
        );
        for bad in ["ISO-8859-1''caf%E9.pdf", "caf.pdf"] {
            assert_eq!(
                disposition_file_name(&format!(
                    r#"attachment; filename*={bad}; filename="cafe.pdf""#
                ))
                .as_deref(),
                Some("cafe.pdf"),
                "{bad}"
            );
        }
        assert_eq!(disposition_file_name("inline"), None);
        assert_eq!(disposition_file_name(r#"inline; filename="""#), None);
    }

    #[test]
    fn path_names() {
        assert_eq!(
            path_file_name("/a/b/My%20Photo.png").as_deref(),
            Some("My Photo.png")
        );
        assert_eq!(path_file_name("/"), None);
        assert_eq!(path_file_name(""), None);
    }

    #[test]
    fn extensions() {
        assert_eq!(with_extension("photo.png".into(), "image/png"), "photo.png");
        assert_eq!(with_extension("photo".into(), "image/png"), "photo.png");
        assert_eq!(
            with_extension("download".into(), "application/x-unknown"),
            "download"
        );
        assert_eq!(with_extension("cat".into(), "image/jpeg"), "cat.jpg");
    }

    #[tokio::test]
    async fn downloads_a_file() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/images/cat"))
            .respond_with(
                ResponseTemplate::new(200).set_body_raw(b"jpegbytes".to_vec(), "image/jpeg"),
            )
            .mount(&server)
            .await;
        let got = local(&format!("{}/images/cat", server.uri()))
            .await
            .unwrap();
        assert_eq!(got.filename, "cat.jpg");
        assert_eq!(got.mime_type, "image/jpeg");
        assert_eq!(got.bytes, b"jpegbytes");
    }

    #[tokio::test]
    async fn names_from_disposition_and_guesses_the_type() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header(
                        "content-disposition",
                        r#"attachment; filename="Q3 report.pdf""#,
                    )
                    .set_body_raw(b"%PDF".to_vec(), "application/octet-stream"),
            )
            .mount(&server)
            .await;
        let got = local(&format!("{}/dl?id=7", server.uri())).await.unwrap();
        assert_eq!(got.filename, "Q3 report.pdf");
        assert_eq!(got.mime_type, "application/pdf");
    }

    #[tokio::test]
    async fn refuses_pages_errors_and_big_files() {
        let server = MockServer::start().await;
        Mock::given(path("/page"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw("<html></html>", "text/html; charset=utf-8"),
            )
            .mount(&server)
            .await;
        Mock::given(path("/gone"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        Mock::given(path("/big"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(vec![0u8; MAX_ATTACHMENT_BYTES as usize + 1], "video/mp4"),
            )
            .mount(&server)
            .await;
        let message = |r: Result<Downloaded, MailError>| r.unwrap_err().to_string();
        assert!(message(local(&format!("{}/page", server.uri())).await).contains("web page"));
        assert!(message(local(&format!("{}/gone", server.uri())).await).contains("404"));
        assert!(message(local(&format!("{}/big", server.uri())).await).contains("25 MB"));
        assert!(message(download("file:///etc/passwd").await).contains("from the web"));
        assert!(message(download("not a url").await).contains("couldn't be read"));
        // The app's own download never reaches this computer or the local network.
        let refused = message(download(&format!("{}/images/cat", server.uri())).await);
        assert!(refused.contains("local network"), "{refused}");
        assert!(message(download("http://192.168.1.1/a.png").await).contains("local network"));
    }
}
