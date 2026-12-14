//! Breaks the XML build cost down by stubbing stages: `cargo run --release --example profile`.
use domparser_core::dom::{Doc, DOC_NODE, TEXT};
use std::time::Instant;
use uppsala::{PullEvent, PullParser};

fn main() {
    let mut s = String::from("<svg xmlns=\"http://www.w3.org/2000/svg\">\n");
    let mut i = 0;
    while s.len() < 20_000_000 {
        s.push_str(&format!("  <g id=\"layer-{i}\" class=\"layer wall\" transform=\"translate({i},{})\">\n    <path d=\"M {i} 0 L 100.5 200.25 L 300 400 C 1 2 3 4 5 6 Z\" stroke=\"#333\" stroke-width=\"0.5\" fill=\"none\"/>\n    <line x1=\"0\" y1=\"0\" x2=\"{i}\" y2=\"10\" class=\"dim\"/>\n    <text x=\"10\" y=\"20\" font-size=\"12\">Label &amp; text {i}</text>\n  </g>\n", i * 2));
        i += 1;
    }
    s.push_str("</svg>\n");
    for stage in 0..5 {
        let t = Instant::now();
        let mut doc = Doc::new(false);
        doc.reserve_text(s.len() / 2);
        let mut parent = DOC_NODE;
        let mut n = 0usize;
        for e in PullParser::new(&s) {
            match e.unwrap() {
                PullEvent::StartElement { name, attributes, .. } => {
                    if stage == 0 {
                        n += attributes.len();
                        continue;
                    }
                    let q = if stage >= 2 {
                        domparser_core::atoms::qname_str(name.namespace_uri.as_deref().unwrap_or(""), "", &name.local_name)
                    } else {
                        1
                    };
                    let el = doc.create_element(q);
                    if stage >= 3 {
                        doc.reserve_attrs(el, attributes.len());
                        for a in &attributes {
                            let aq = if stage >= 4 { domparser_core::atoms::qname_str("", "", &a.name.local_name) } else { 1 };
                            doc.push_attr(el, aq, &a.value);
                        }
                    }
                    doc.append(parent, el);
                    parent = el;
                }
                PullEvent::EndElement { .. } => {
                    if stage > 0 {
                        parent = doc.node(parent).parent;
                    }
                }
                PullEvent::Text { content, .. } => {
                    if stage == 0 || parent == DOC_NODE {
                        continue;
                    }
                    let t = doc.create_text(TEXT, &content);
                    doc.append(parent, t);
                }
                _ => {}
            }
        }
        let built = t.elapsed().as_secs_f64() * 1e3;
        let t = Instant::now();
        drop(doc);
        println!("stage {stage}: {built:.0} ms (drop {:.0} ms) {n}", t.elapsed().as_secs_f64() * 1e3);
    }
}
