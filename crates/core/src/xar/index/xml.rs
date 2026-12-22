//! Bound XML parser work and interpret only direct XAR fields.

use alloc::{collections::BTreeSet, string::String, vec::Vec};
use core::ops::Range;
use roxmltree::Node;

use super::{Digest, IndexError};

/// Count parser work before tree construction. The syntax parser still validates
/// every construct. Quotes, comments, CDATA, and processing instructions prevent
/// their embedded delimiters from affecting the element and attribute counts.
pub(super) fn admit(mut xml: &str, limit: usize) -> Result<(), IndexError> {
    let mut tags = 0;
    let mut depth: usize = 0;
    while let Some((_, body)) = xml.split_once('<') {
        tags += 1;
        if tags > limit {
            return Err(IndexError::Limit);
        }
        if let Some((body, end)) = [("!--", "-->"), ("![CDATA[", "]]>"), ("?", "?>")]
            .into_iter()
            .find_map(|(kind, end)| body.strip_prefix(kind).map(|text| (text, end)))
        {
            xml = body.split_once(end).ok_or(IndexError::Xml)?.1;
            continue;
        }
        // XAR has no DTD, external entity, or other markup declaration.
        if body.starts_with('!') {
            return Err(IndexError::Profile);
        }
        let end = tag_end(body)?;
        if body.starts_with('/') {
            depth = depth.checked_sub(1).ok_or(IndexError::Xml)?;
        } else {
            if depth == 64 {
                return Err(IndexError::Limit);
            }
            depth += usize::from(!body[..end].ends_with('/'));
        }
        xml = &body[end + 1..];
    }
    Ok(())
}

/// Return the first unquoted tag terminator and cap attribute work. Each
/// well-formed attribute needs one unquoted equals sign. Counting the signs
/// also rejects malformed tags early if they exceed the same budget.
fn tag_end(body: &str) -> Result<usize, IndexError> {
    let mut quote = None;
    let mut attributes = 0;
    for (offset, byte) in body.bytes().enumerate() {
        if let Some(delimiter) = quote {
            if byte == delimiter {
                quote = None;
            }
            continue;
        }
        match byte {
            b'"' | b'\'' => quote = Some(byte),
            b'=' => {
                attributes += 1;
                if attributes > 128 {
                    return Err(IndexError::Limit);
                }
            }
            b'>' => return Ok(offset),
            b'<' => return Err(IndexError::Xml),
            _ => {}
        }
    }
    Err(IndexError::Xml)
}

/// Ensure XAR field lookups are unambiguous throughout the parsed tree.
pub(super) fn validate_tree(root: Node<'_, '_>) -> Result<(), IndexError> {
    for node in root.descendants().filter(Node::is_element) {
        if node.tag_name().namespace().is_some()
            || node.attributes().any(|attr| attr.namespace().is_some())
            || node.namespaces().any(|namespace| namespace.name() != Some("xml"))
        {
            return Err(IndexError::Profile);
        }
        let mut seen = BTreeSet::new();
        for child in elements(node) {
            let name = child.tag_name().name();
            if !matches!(name, "file" | "ea") && !seen.insert(name) {
                return Err(IndexError::Xml);
            }
        }
    }
    Ok(())
}

/// Expose only direct children so offsets inside an extended attribute
/// cannot become authority for the file that contains it.
pub(super) fn elements<'a, 'input>(node: Node<'a, 'input>) -> impl Iterator<Item = Node<'a, 'input>> {
    node.children().filter(Node::is_element)
}

pub(super) fn element<'a, 'input>(node: Node<'a, 'input>, name: &str) -> Option<Node<'a, 'input>> {
    elements(node).find(|child| child.has_tag_name(name))
}

/// Read a scalar field, preserving XML parser text and CDATA order.
pub(super) fn text(node: Node<'_, '_>) -> Result<String, IndexError> {
    if elements(node).next().is_some() {
        return Err(IndexError::Xml);
    }
    Ok(node
        .children()
        .filter(Node::is_text)
        .filter_map(|child| child.text())
        .collect())
}

pub(super) fn scalar(node: Node<'_, '_>, name: &str) -> Result<String, IndexError> {
    text(element(node, name).ok_or(IndexError::Xml)?)
}

pub(super) fn decimal(value: &str) -> bool {
    value == "0"
        || value
            .as_bytes()
            .first()
            .is_some_and(|first| matches!(first, b'1'..=b'9'))
            && value.bytes().all(|byte| byte.is_ascii_digit())
}

pub(super) fn integer(node: Node<'_, '_>, name: &str) -> Result<u64, IndexError> {
    let value = scalar(node, name)?;
    if !decimal(&value) {
        return Err(IndexError::Xml);
    }
    value.parse().map_err(|_| IndexError::Extent)
}

/// Validate before adding so overflow cannot wrap a member range.
pub(super) fn extent(offset: u64, length: u64, size: u64) -> Result<Range<u64>, IndexError> {
    if offset > size || length > size - offset {
        return Err(IndexError::Extent);
    }
    Ok(offset..offset + length)
}

/// Decode one optional digest field. Unsupported algorithms are inert metadata.
pub(super) fn digest(node: Node<'_, '_>, name: &str) -> Result<Option<Digest>, IndexError> {
    let Some(node) = element(node, name) else {
        return Ok(None);
    };
    let algorithm = node
        .attribute("style")
        .filter(|label| !label.is_empty())
        .ok_or(IndexError::Xml)?;
    let value = text(node)?;
    let width = match algorithm {
        "sha1" => Some(20),
        "sha256" => Some(32),
        "sha512" => Some(64),
        _ => None,
    };
    if value.is_empty() || value.len() % 2 != 0 || width.is_some_and(|width| value.len() != 2 * width) {
        return Err(IndexError::Xml);
    }
    let mut bytes = Vec::with_capacity(value.len() / 2);
    for pair in value.as_bytes().chunks_exact(2) {
        let high = char::from(pair[0]).to_digit(16).ok_or(IndexError::Xml)?;
        let low = char::from(pair[1]).to_digit(16).ok_or(IndexError::Xml)?;
        bytes.push(((high << 4) | low) as u8);
    }
    Ok(Some(Digest {
        algorithm: algorithm.into(),
        bytes,
    }))
}
