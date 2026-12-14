//! Times the native XML path on a generated SVG: `cargo run --release --example parse_bench [megabytes]`.
use std::time::Instant;

fn generate(target: usize) -> String {
    let mut s = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" viewBox=\"0 0 10000 10000\">\n");
    let mut i = 0;
    while s.len() < target {
        s.push_str(&format!("  <g id=\"layer-{i}\" class=\"layer {}\" transform=\"translate({i},{})\">\n    <path d=\"M {i} 0 L 100.5 200.25 L 300 400 C 1 2 3 4 5 6 Z\" stroke=\"#333\" stroke-width=\"0.5\" fill=\"none\"/>\n    <line x1=\"0\" y1=\"0\" x2=\"{i}\" y2=\"10\" class=\"dim\"/>\n    <text x=\"10\" y=\"20\" font-size=\"12\">Label &amp; text {i}</text>\n    <use xlink:href=\"#sym{}\" x=\"1\" y=\"2\"/>\n  </g>\n", if i % 3 == 0 { "wall" } else { "door" }, i * 2, i % 7));
        i += 1;
    }
    s.push_str("</svg>\n");
    s
}

fn main() {
    let megabytes: usize = std::env::args().nth(1).and_then(|a| a.parse().ok()).unwrap_or(20);
    let source = generate(megabytes * 1_000_000);
    let mb = source.len() as f64 / 1e6;
    for _ in 0..3 {
        let t = Instant::now();
        let mut events = 0usize;
        for e in uppsala::PullParser::new(&source) {
            e.unwrap();
            events += 1;
        }
        let tokenize = t.elapsed().as_secs_f64();
        let t = Instant::now();
        let doc = domparser_core::xml::parse_document(&source).ok().unwrap();
        let build = t.elapsed().as_secs_f64();
        let t = Instant::now();
        let out = domparser_core::serialize::serialize_xml(&doc, 1, false).ok().unwrap();
        let serialize = t.elapsed().as_secs_f64();
        let t = Instant::now();
        let hits = domparser_core::select::query_all(&doc, 1, "g.wall > path[stroke]").ok().unwrap().len();
        let query = t.elapsed().as_secs_f64();
        println!(
            "{mb:.1} MB: tokenize {:.0} ms ({:.0} MB/s, {events} events), parse {:.0} ms ({:.0} MB/s, {} nodes), serialize {:.0} ms ({} bytes), query {:.1} ms ({hits} hits)",
            tokenize * 1e3, mb / tokenize, build * 1e3, mb / build, doc.node_count(), serialize * 1e3, out.len(), query * 1e3
        );
    }
}
