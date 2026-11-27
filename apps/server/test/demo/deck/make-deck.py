# Builds the two versions of Emma's board deck for the demo seed (run: /usr/bin/python3 make-deck.py).
# v1 is yesterday's deck; v2 is this morning's edit, which moves the hiring plan to the appendix.
from pptx import Presentation
from pptx.util import Pt

MAIN = [
    ("Launch deck v7", "Board call, November"),
    ("Runway", "Cash in bank $3.05M. Monthly burn $216k. Runway 14 months."),
    ("Launch: 15 December", "200 Arden stores at launch. Press embargo 9am on launch day."),
    ("Partners", "Arden: legal review, signature this week. Harbor & Co: proposal. Alpine Retail: intro."),
]
HIRING = ("Hiring plan", "Q1: a supply-chain lead in January and two retail account managers in February.")
ASKS = ("Asks of the board", "Approve the launch budget. Introductions to two more retail chains.")
APPENDIX = ("Appendix A: Hiring plan", "Q1: a supply-chain lead in January and two retail account managers in February. Cost from February: $38k a month, in the Finance plan 2026.")

def build(slides, path):
    p = Presentation()
    for title, body in slides:
        s = p.slides.add_slide(p.slide_layouts[1])
        s.shapes.title.text = title
        s.placeholders[1].text = body
        for para in s.placeholders[1].text_frame.paragraphs:
            for r in para.runs: r.font.size = Pt(24)
    p.save(path)

build(MAIN + [HIRING, ASKS], "deck-v1.pptx")
build(MAIN + [ASKS, APPENDIX], "deck-v2.pptx")
print("ok")
