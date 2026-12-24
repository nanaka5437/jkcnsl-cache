.pragma library

var themes = {
    navy:  { bg: "#0d1b2a", bg2: "#0f2035", header: "#0a1628", text: "#dce8f8", sub: "#7090b8", accent: "#42a5f5", border: "#12294a" },
    dark:  { bg: "#121212", bg2: "#1e1e1e", header: "#0a0a0a", text: "#e0e0e0", sub: "#9e9e9e", accent: "#bb86fc", border: "#333333" },
    green: { bg: "#0a1f0a", bg2: "#0f2a0f", header: "#081508", text: "#d8f0d8", sub: "#7a9e7a", accent: "#66bb6a", border: "#1a3a1a" },
    wine:  { bg: "#1a0a0f", bg2: "#250f15", header: "#120708", text: "#f0d8dc", sub: "#9e7880", accent: "#ef9a9a", border: "#3a1a20" },
    white: { bg: "#f5f5f5", bg2: "#ffffff", header: "#e8e8e8", text: "#212121", sub: "#757575", accent: "#1976d2", border: "#e0e0e0" },
    cream: { bg: "#fdf6e3", bg2: "#f5efda", header: "#e8e0c8", text: "#3d3520", sub: "#7d7060", accent: "#8d6e63", border: "#e0d8c0" },
}

function get(name) {
    return themes[name] || themes.navy
}

function genreColor(code) {
    var map = {
        "0x0": "#546e7a", "0x1": "#4caf50", "0x2": "#ff9800",
        "0x3": "#e91e63", "0x4": "#9c27b0", "0x5": "#ffc107",
        "0x6": "#2196f3", "0x7": "#00bcd4", "0x8": "#795548",
        "0x9": "#8bc34a", "0xa": "#ff5722", "0xb": "#607d8b",
        "0xf": "#616161",
    }
    // サーバーのジャンルコードは "0xA" のように大文字で届く
    return map[String(code || "").toLowerCase()] || "#37474f"
}

function _mailTokens(mail) {
    if (!mail) return []
    return mail.toLowerCase().trim().split(/\s+/)
}

function mailColor(mail) {
    var tokens = _mailTokens(mail)
    var colorMap = {
        "red": "#ef5350", "blue": "#42a5f5", "green": "#66bb6a",
        "yellow": "#ffca28", "orange": "#ffa726", "pink": "#f48fb1",
        "purple": "#ce93d8", "cyan": "#4dd0e1", "white": "#ffffff",
        "black": "#000000"
    }
    var result = "#d0d8e8"
    for (var i = 0; i < tokens.length; i++) {
        var t = tokens[i]
        if (colorMap.hasOwnProperty(t)) result = colorMap[t]
        else if (/^#[0-9a-f]{6}$/.test(t)) result = t
    }
    return result
}

function mailFontSize(mail, base) {
    var tokens = _mailTokens(mail)
    var result = base
    for (var i = 0; i < tokens.length; i++) {
        if (tokens[i] === "big") result = base * 1.5
        else if (tokens[i] === "small") result = base * 0.8
        else if (tokens[i] === "medium") result = base
    }
    return result
}

function mailPosition(mail) {
    var tokens = _mailTokens(mail)
    var result = "naka"
    for (var i = 0; i < tokens.length; i++) {
        if (tokens[i] === "ue" || tokens[i] === "shita" || tokens[i] === "naka")
            result = tokens[i]
    }
    return result
}
