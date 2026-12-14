//! The engine behind the `domparser` package: an arena DOM (`dom`), parsers that build into it
//! (`xml`, `html`), serializers (`serialize`), and queries over it (`select`, `xpath`). It has
//! no JavaScript dependency; the N-API bindings live in the crate at the repository root.

pub mod atoms;
pub mod dom;
pub mod dtd;
pub mod html;
pub mod select;
pub mod serialize;
pub mod xml;
pub mod xpath;
