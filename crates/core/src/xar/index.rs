//! An owned file index admitted from one stable Apple XAR1 source.

use alloc::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    string::String,
    vec::Vec,
};
use core::ops::Range;
use roxmltree::{Document, Node, ParsingOptions};

use super::{Checksum, Error, Header, Limits};

mod batch;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod parallel;
mod read;
pub(super) use read::ReadPlan;
mod source;
mod xml;
pub use batch::{BatchError, BatchLimits, BatchRead, BatchSourceError, Selection, TargetSelection};
pub use read::{ChecksumStatus, ReadLimits, ReadTarget, Receipt};
pub use source::{RangeIndex, SourceError};
use xml::{element, elements, extent, integer, scalar, text};

/// Limits for opening one archive. Extents use heap-relative offsets.
#[derive(Clone, Copy, Debug)]
pub struct IndexLimits {
    /// Compressed TOC, XML output and DEFLATE block ceilings.
    pub toc: Limits,
    /// Maximum opening and closing XML tags, up to 30,000.
    pub tags: usize,
    /// Maximum number of file records, including directories and links.
    pub entries: usize,
    /// Maximum bytes in a complete UTF-8 logical path.
    pub path: usize,
    /// Maximum retained metadata estimate, including TOC bytes.
    pub metadata: usize,
    /// Maximum compressed TOC bytes to hash.
    pub verify: usize,
}

impl Default for IndexLimits {
    fn default() -> Self {
        Self {
            toc: Limits {
                packed: 1 << 20,
                xml: 1 << 20,
                blocks: 30_000,
            },
            tags: 20_000,
            entries: 10_000,
            path: 4096,
            metadata: 4 << 20,
            verify: 1 << 20,
        }
    }
}

/// Why an index could not be returned.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IndexError {
    /// The fixed header or zlib frame was refused.
    Frame(Error),
    /// BZip2 member framing or transform failed.
    Bzip(crate::bzip::stream::Error),
    /// LZMA-Alone member framing or range decoding failed.
    Lzma(crate::lzma::AloneError),
    /// The indexed XZ member framing or block decoding failed.
    Xz(crate::xz::Error),
    /// An XML syntax, hierarchy, or field error.
    Xml,
    /// An unsupported XML or archive feature.
    Profile,
    /// A caller budget or implementation ceiling was exceeded.
    Limit,
    /// A heap-relative range is outside the source or overlaps the TOC digest.
    Extent,
    /// The archived TOC digest differs from the compressed TOC bytes.
    Checksum,
}

impl From<Error> for IndexError {
    fn from(error: Error) -> Self {
        Self::Frame(error)
    }
}

/// Declared storage method. Other labels remain inspectable metadata.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Encoding {
    /// Bytes stored directly in the heap.
    Stored,
    /// Apple's application/x-gzip label uses an RFC 1950 zlib frame.
    Zlib,
    /// Apple's application/x-bzip2 label carries one BZip2 member.
    Bzip,
    /// The application/x-lzma label carries one LZMA-Alone stream.
    Lzma,
    /// The application/x-xz label carries one indexed XZ stream.
    Xz,
    /// A method whose payload format is outside this reader's profile.
    Other(String),
}

/// One declared digest over the archived or the extracted member bytes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Digest {
    /// Archive-declared algorithm label.
    pub algorithm: String,
    /// Expected digest bytes decoded from the XML field.
    pub bytes: Vec<u8>,
}

/// An admitted heap extent and its separate checksum scopes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Data {
    /// Stored bytes relative to the start of the heap.
    pub range: Range<u64>,
    /// Decoded byte length.
    pub size: u64,
    /// Encoding of the stored bytes.
    pub encoding: Encoding,
    /// Checksum of the stored bytes.
    pub archived: Option<Digest>,
    /// Checksum of the decoded bytes.
    pub extracted: Option<Digest>,
}

/// Opaque extended-attribute metadata. Opening an index has no filesystem effects.
#[derive(Debug, Eq, PartialEq)]
pub struct Attribute {
    /// Name declared by the archive.
    pub name: String,
    /// Stored extent and checksum declarations.
    pub data: Data,
}

/// One entry, in document order. Paths are logical names inside the archive.
#[derive(Debug, Eq, PartialEq)]
pub struct Entry {
    /// Canonical decimal ID from the archive.
    pub id: String,
    /// Full path made of validated single-name components.
    pub path: String,
    /// Type declared in the TOC, such as file, directory, or hardlink.
    pub kind: String,
    /// Payload declared by this entry. Resolve a hardlink alias with the index's `data` method.
    pub data: Option<Data>,
    /// Extended attributes, kept separate from payload authority.
    pub attributes: Vec<Attribute>,
}

/// File metadata for an immutable XAR byte slice after checking the TOC digest when provided.
#[derive(Debug)]
pub struct Index<'a> {
    data: Catalog,
    archive: &'a [u8],
}

/// Parsed metadata shared by slice and positional readers.
#[derive(Debug)]
pub(super) struct Catalog {
    pub(super) entries: Vec<Entry>,
    owners: Vec<usize>,
    checksum: Checksum,
    heap_offset: usize,
}

impl<'a> Index<'a> {
    /// Decode, validate and index the Apple XAR1 TOC. Only the fixed header, TOC,
    /// and TOC digest bytes are inspected. The caller owns the 32 KiB history buffer.
    ///
    /// # Errors
    ///
    /// Refuses unsupported profiles, invalid metadata, budget excesses, and
    /// integrity failures. An error returns no index or partial entries.
    pub fn open(archive: &'a [u8], history: &mut [u8], limits: IndexLimits) -> Result<Self, IndexError> {
        let data = Catalog::open(archive.len() as u64, history, limits, source::slice(archive))
            .map_err(SourceError::format_only)?;
        Ok(Self { data, archive })
    }

    /// Entries in TOC document order.
    #[must_use]
    pub fn entries(&self) -> &[Entry] {
        &self.data.entries
    }

    /// Effective payload for an entry ordinal, including a validated hardlink alias.
    #[must_use]
    pub fn data(&self, entry: usize) -> Option<&Data> {
        self.data.payload(entry)
    }

    /// Algorithm of the verified compressed TOC digest, or none if absent.
    #[must_use]
    pub fn checksum(&self) -> Checksum {
        self.data.checksum
    }

    /// Archive offset from which all entry and attribute ranges are measured.
    #[must_use]
    pub fn heap_offset(&self) -> usize {
        self.data.heap_offset
    }
}

impl Catalog {
    /// Both indexes borrow one payload declaration for the original and its aliases.
    fn payload(&self, entry: usize) -> Option<&Data> {
        self.entries[*self.owners.get(entry)?].data.as_ref()
    }

    /// Read the framing, XML, and digest as separate extents of the same stable source.
    fn open<'src, E>(
        source_bytes: u64,
        history: &mut [u8],
        limits: IndexLimits,
        mut read: impl FnMut(u64, usize) -> Result<Cow<'src, [u8]>, SourceError<E>>,
    ) -> Result<Self, SourceError<E>> {
        if source_bytes < super::HEADER_BYTES as u64 {
            return Err(IndexError::Frame(Error::Truncated).into());
        }
        let prefix = read(0, super::HEADER_BYTES)?;
        let header = Header::read(&prefix, source_bytes, limits.toc).map_err(IndexError::from)?;
        drop(prefix);
        Self::admit_header(header, limits)?;
        let range = header.toc_range();
        let packed = read(range.start as u64, range.len())?;
        Self::decode(header, source_bytes, &packed, history, limits, |name, range| {
            let expected = read(
                header.toc_range().end as u64 + range.start,
                (range.end - range.start) as usize,
            )?;
            if !matches_digest(name, &packed, &expected)? {
                return Err(IndexError::Checksum.into());
            }
            Ok(())
        })
    }

    /// Bound metadata and checksum work before fetching the compressed TOC.
    pub(super) fn admit_header(header: Header, limits: IndexLimits) -> Result<(), IndexError> {
        if header.xml_bytes() > limits.metadata
            || limits.tags > 30_000
            || limits.verify > 16 << 20
            || (header.checksum() != Checksum::None && header.toc_range().len() > limits.verify)
        {
            return Err(IndexError::Limit);
        }
        Ok(())
    }

    /// Decode a checked TOC. A staged caller can retain the digest request privately.
    pub(super) fn decode<E>(
        header: Header,
        source_bytes: u64,
        packed: &[u8],
        history: &mut [u8],
        limits: IndexLimits,
        verify: impl FnOnce(&'static str, &Range<u64>) -> Result<(), SourceError<E>>,
    ) -> Result<Self, SourceError<E>> {
        let range = header.toc_range();
        let heap_bytes = source_bytes - range.end as u64;
        let checksum = header.checksum();
        let mut output = alloc::vec![0; header.xml_bytes()];
        let xml = header
            .decode_toc(packed, &mut output, history)
            .map_err(IndexError::from)?;
        xml::admit(xml, limits.tags)?;
        let doc = Document::parse_with_options(
            xml,
            ParsingOptions {
                allow_dtd: false,
                entity_resolver: None,
                // Every element spends a tag. Text, comments and PIs fit within the
                // same linear node budget, with headroom for text between tags.
                nodes_limit: (limits.tags as u32) * 6 + 1,
            },
        )
        .map_err(|error| match error {
            roxmltree::Error::NodesLimitReached => IndexError::Limit,
            _ => IndexError::Xml,
        })?;

        let root = doc.root_element();
        if !root.has_tag_name("xar") {
            return Err(IndexError::Xml.into());
        }
        xml::validate_tree(root)?;
        let toc = element(root, "toc").ok_or(IndexError::Xml)?;
        if ["heap", "encoding", "encryption"]
            .into_iter()
            .any(|kind| element(toc, kind).is_some())
        {
            return Err(IndexError::Profile.into());
        }
        let digest = if let Some((name, range)) = toc_digest(toc, checksum, heap_bytes)? {
            verify(name, &range)?;
            Some(range)
        } else {
            None
        };
        let mut index = Builder {
            limits,
            retained: xml.len(),
            heap_bytes,
            digest,
            entries: Vec::new(),
            ids: BTreeMap::new(),
            links: Vec::new(),
            paths: BTreeSet::new(),
        };
        index.files(toc, "", 1)?;
        let owners = index.owners()?;
        Ok(Self {
            entries: index.entries,
            owners,
            checksum,
            heap_offset: range.end,
        })
    }
}

/// Resolve the digest location from direct TOC fields before reading it.
fn toc_digest(
    toc: Node<'_, '_>,
    checksum: Checksum,
    heap_bytes: u64,
) -> Result<Option<(&'static str, Range<u64>)>, IndexError> {
    let declaration = element(toc, "checksum");
    let (name, width) = match checksum {
        Checksum::None => {
            if declaration.is_some_and(|node| node.attribute("style") != Some("none")) {
                return Err(IndexError::Xml);
            }
            return Ok(None);
        }
        Checksum::Sha1 => ("sha1", 20),
        Checksum::Sha256 => ("sha256", 32),
        Checksum::Sha512 => ("sha512", 64),
    };
    let declaration = declaration.ok_or(IndexError::Xml)?;
    if declaration.attribute("style") != Some(name) || integer(declaration, "size")? != width {
        return Err(IndexError::Xml);
    }
    Ok(Some((
        name,
        extent(integer(declaration, "offset")?, width, heap_bytes)?,
    )))
}

/// Reuse established digest implementations for XAR wire interoperability.
pub(super) fn matches_digest(name: &str, bytes: &[u8], expected: &[u8]) -> Result<bool, IndexError> {
    use sha1::Digest as _;
    use sha2::Digest as _;
    Ok(match name {
        "sha1" => &sha1::Sha1::digest(bytes)[..] == expected,
        "sha256" => &sha2::Sha256::digest(bytes)[..] == expected,
        "sha512" => &sha2::Sha512::digest(bytes)[..] == expected,
        _ => return Err(IndexError::Profile),
    })
}

/// Collect entries in preorder, then resolve file IDs independently of declaration order.
struct Builder {
    limits: IndexLimits,
    retained: usize,
    heap_bytes: u64,
    digest: Option<Range<u64>>,
    entries: Vec<Entry>,
    ids: BTreeMap<String, usize>,
    links: Vec<Option<String>>,
    paths: BTreeSet<String>,
}

impl Builder {
    /// Charge estimated retained metadata before copying another path or record.
    fn reserve(&mut self, bytes: usize) -> Result<(), IndexError> {
        if bytes > self.limits.metadata - self.retained {
            return Err(IndexError::Limit);
        }
        self.retained += bytes;
        Ok(())
    }

    /// Walk only direct file children and admit the depth before descending.
    fn files(&mut self, parent: Node<'_, '_>, base: &str, depth: usize) -> Result<(), IndexError> {
        for file in elements(parent).filter(|node| node.has_tag_name("file")) {
            if depth > 32 || self.entries.len() >= self.limits.entries {
                return Err(IndexError::Limit);
            }
            let id = file.attribute("id").ok_or(IndexError::Xml)?;
            if !xml::decimal(id) || self.ids.contains_key(id) {
                return Err(IndexError::Xml);
            }

            let name = element(file, "name").ok_or(IndexError::Xml)?;
            if name.attributes().len() != 0 {
                return Err(IndexError::Profile);
            }
            let name = text(name)?;
            if name.is_empty()
                || matches!(name.as_str(), "." | "..")
                || name.bytes().any(|byte| byte < 32 || matches!(byte, 127 | b'/' | b'\\'))
            {
                return Err(IndexError::Profile);
            }
            let path_bytes = base.len() + usize::from(!base.is_empty()) + name.len();
            if path_bytes > self.limits.path {
                return Err(IndexError::Limit);
            }
            self.reserve(256 + path_bytes)?;
            let mut path = String::with_capacity(path_bytes);
            if !base.is_empty() {
                path.push_str(base);
                path.push('/');
            }
            path.push_str(&name);
            if !self.paths.insert(path.clone()) {
                return Err(IndexError::Xml);
            }

            if ["encryption", "content", "encoding"]
                .into_iter()
                .any(|kind| element(file, kind).is_some())
            {
                return Err(IndexError::Profile);
            }
            let type_node = element(file, "type").ok_or(IndexError::Xml)?;
            let kind = text(type_node)?;
            let link = match (kind.as_str(), type_node.attribute("link")) {
                ("hardlink", Some(_)) if element(file, "link").is_some() => return Err(IndexError::Xml),
                ("hardlink", Some("original")) => None,
                ("hardlink", Some(target)) if target != "0" && xml::decimal(target) => {
                    if element(file, "data").is_some() || element(file, "size").is_some() {
                        return Err(IndexError::Xml);
                    }
                    self.reserve(target.len())?;
                    Some(String::from(target))
                }
                ("hardlink", _) | (_, Some(_)) => return Err(IndexError::Xml),
                _ => None,
            };
            let data = element(file, "data").map(|node| self.data(node, false)).transpose()?;
            if data.is_none()
                && matches!(kind.as_str(), "file" | "hardlink")
                && element(file, "size").is_some()
                && integer(file, "size")? != 0
            {
                return Err(IndexError::Xml);
            }
            let mut attributes = Vec::new();
            for node in elements(file).filter(|node| node.has_tag_name("ea")) {
                self.reserve(128)?;
                attributes.push(Attribute {
                    name: scalar(node, "name")?,
                    data: self.data(node, true)?,
                });
            }
            self.ids.insert(id.into(), self.entries.len());
            self.links.push(link);
            let nested = element(file, "file").is_some();
            if nested && kind != "directory" {
                return Err(IndexError::Xml);
            }
            self.entries.push(Entry {
                id: id.into(),
                path: path.clone(),
                kind,
                data,
                attributes,
            });
            if nested {
                self.files(file, &path, depth + 1)?;
            }
        }
        Ok(())
    }

    /// Each alias must name an original directly. Chains and cycles have no authority.
    fn owners(&self) -> Result<Vec<usize>, IndexError> {
        self.links
            .iter()
            .enumerate()
            .map(|(entry, link)| {
                let Some(link) = link else { return Ok(entry) };
                let &owner = self.ids.get(link).ok_or(IndexError::Xml)?;
                if self.entries[owner].kind != "hardlink" || self.links[owner].is_some() {
                    return Err(IndexError::Xml);
                }
                Ok(owner)
            })
            .collect()
    }

    /// Only fields on this data node can establish its heap range.
    fn data(&self, node: Node<'_, '_>, attribute: bool) -> Result<Data, IndexError> {
        for field in elements(node) {
            match field.tag_name().name() {
                "offset" | "length" | "size" | "encoding" | "archived-checksum" | "extracted-checksum" => {}
                "name" if attribute => {}
                _ => return Err(IndexError::Profile),
            }
        }
        let length = integer(node, "length")?;
        let range = extent(integer(node, "offset")?, length, self.heap_bytes)?;
        if length != 0
            && self
                .digest
                .as_ref()
                .is_some_and(|digest| range.start < digest.end && digest.start < range.end)
        {
            return Err(IndexError::Extent);
        }

        let size = integer(node, "size")?;
        let encoding = match element(node, "encoding").and_then(|value| value.attribute("style")) {
            None | Some("application/octet-stream") => {
                if length != size {
                    return Err(IndexError::Xml);
                }
                Encoding::Stored
            }
            Some("application/x-gzip") => Encoding::Zlib,
            Some("application/x-bzip2") => Encoding::Bzip,
            Some("application/x-lzma") => Encoding::Lzma,
            Some("application/x-xz") => Encoding::Xz,
            Some(label) => Encoding::Other(label.into()),
        };
        Ok(Data {
            range,
            size,
            encoding,
            archived: xml::digest(node, "archived-checksum")?,
            extracted: xml::digest(node, "extracted-checksum")?,
        })
    }
}
