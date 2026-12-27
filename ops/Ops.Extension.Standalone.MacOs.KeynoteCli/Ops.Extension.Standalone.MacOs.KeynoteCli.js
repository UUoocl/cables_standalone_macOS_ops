/**
 * Ops.Extension.Standalone.MacOs.KeynoteCli
 * Controls Apple Keynote on macOS via JavaScript for Automation (JXA) using op inputs.
 */

const
    inStart = op.inTriggerButton("Start"),
    inStop = op.inTriggerButton("Stop"),
    inPlay = op.inTriggerButton("Play"),
    inNext = op.inTriggerButton("Next Slide"),
    inPrev = op.inTriggerButton("Previous Slide"),

    inSlideNumber = op.inInt("Slide Number", 1),
    inGoto = op.inTriggerButton("Go To Slide"),

    inSceneName = op.inString("Scene Name", ""),
    inSceneUuid = op.inString("Scene UUID", ""),
    inSetScene = op.inTriggerButton("Set Scene"),

    inGetActiveIndex = op.inTriggerButton("Get Active Index"),
    inGetSlides = op.inTriggerButton("Get Slides"),

    outDone = op.outTrigger("Completed"),
    outResult = op.outObject("Result"),
    outActiveIndex = op.outNumber("Active Index", 0),
    outSlides = op.outArray("Slides"),
    outRunning = op.outBoolNum("Running", false),
    outError = op.outTrigger("Error"),
    outErrorMsg = op.outString("Error Message", "");

op.setPortGroup("Playback", [inStart, inStop, inPlay, inNext, inPrev]);
op.setPortGroup("Navigation", [inSlideNumber, inGoto]);
op.setPortGroup("Scene Metadata", [inSceneName, inSceneUuid, inSetScene]);
op.setPortGroup("Query", [inGetActiveIndex, inGetSlides]);

let activeChild = null;
let isDeleted = false;

function getChildProcess()
{
    try
    {
        if (typeof op.require === "function")
        {
            return op.require("child_process");
        }
        return require("child_process");
    }
    catch (e)
    {
        return null;
    }
}

function setError(msg)
{
    if (isDeleted) return;
    op.logError("[KeynoteCli] Error:", msg);
    outErrorMsg.set(msg);
    op.setUiAttrib({ extendTitle: "Error" });
    outError.trigger();
}

function runJxaCommand(commandName, jxaCode)
{
    if (isDeleted) return;

    if (activeChild)
    {
        op.logWarn("[KeynoteCli] Another Keynote command is already running.");
        return;
    }

    const cp = getChildProcess();
    if (!cp)
    {
        setError("Could not load child_process module. Are you in Cables Standalone?");
        return;
    }

    outRunning.set(true);
    outErrorMsg.set("");
    op.setUiAttrib({ extendTitle: commandName + "..." });

    const child = cp.spawn("osascript", ["-l", "JavaScript"]);
    activeChild = child;

    let stdout = "";
    let stderr = "";
    let finished = false;

    if (child.stdout)
    {
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (data) => { stdout += data; });
    }

    if (child.stderr)
    {
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (data) => { stderr += data; });
    }

    function finalize(err, rawStdout)
    {
        if (finished || isDeleted) return;
        finished = true;
        activeChild = null;
        outRunning.set(false);

        if (err)
        {
            setError("JXA Script Execution Error: " + err.message);
            return;
        }

        let parsedResult = null;
        try
        {
            parsedResult = JSON.parse(rawStdout);
        }
        catch (e)
        {
            parsedResult = { raw: rawStdout };
        }

        if (parsedResult && parsedResult.error)
        {
            if (typeof parsedResult.activeIndex === "number")
            {
                outActiveIndex.set(parsedResult.activeIndex);
            }
            setError(parsedResult.error);
            return;
        }

        if (parsedResult)
        {
            const idx = typeof parsedResult.activeIndex === "number"
                ? parsedResult.activeIndex
                : (typeof parsedResult.ActiveIndex === "number" ? parsedResult.ActiveIndex : null);
            if (idx !== null) outActiveIndex.set(idx);
            if (Array.isArray(parsedResult.Slides)) outSlides.set(parsedResult.Slides);
        }

        outResult.set(parsedResult);
        op.setUiAttrib({ extendTitle: commandName });
        outDone.trigger();
    }

    child.on("close", (code) =>
    {
        if (code !== 0)
        {
            finalize(new Error(stderr.trim() || ("osascript exited with code " + code)), "");
        }
        else
        {
            finalize(null, stdout.trim());
        }
    });

    child.on("error", (err) =>
    {
        finalize(err, "");
    });

    if (child.stdin)
    {
        child.stdin.on("error", () => {});
        child.stdin.write(jxaCode);
        child.stdin.end();
    }
}

inStart.onTriggered = () =>
{
    runJxaCommand("Start", `
        (function() {
            try {
                var keynote = Application('Keynote');
                keynote.activate();
                return JSON.stringify({ status: "success", message: "Keynote started" });
            } catch (err) {
                return JSON.stringify({ error: err.message });
            }
        })()
    `);
};

inStop.onTriggered = () =>
{
    runJxaCommand("Stop", `
        (function() {
            try {
                var keynote = Application('Keynote');
                if (keynote.running()) {
                    keynote.quit();
                    return JSON.stringify({ status: "success", message: "Keynote stopped" });
                }
                return JSON.stringify({ error: "Keynote was not running" });
            } catch (err) {
                return JSON.stringify({ error: err.message });
            }
        })()
    `);
};

inPlay.onTriggered = () =>
{
    runJxaCommand("Play", `
        (function() {
            try {
                var keynote = Application('Keynote');
                if (!keynote.running()) {
                    return JSON.stringify({ error: "Keynote is not running" });
                }
                if (keynote.documents.length === 0) {
                    return JSON.stringify({ error: "No presentation open in Keynote" });
                }
                var doc = keynote.documents[0];
                doc.start();
                var currentNum = doc.currentSlide().slideNumber();
                return JSON.stringify({ status: "success", message: "Started presentation slideshow", activeIndex: currentNum });
            } catch (err) {
                return JSON.stringify({ error: "Failed to play presentation: " + err.message });
            }
        })()
    `);
};

inNext.onTriggered = () =>
{
    runJxaCommand("Next Slide", `
        (function() {
            try {
                var keynote = Application('Keynote');
                if (!keynote.running()) {
                    return JSON.stringify({ error: "Keynote is not running" });
                }
                if (keynote.documents.length === 0) {
                    return JSON.stringify({ error: "No document is open in Keynote" });
                }
                var doc = keynote.documents[0];
                if (keynote.playing()) {
                    doc.showNext();
                    var currentNum = doc.currentSlide().slideNumber();
                    return JSON.stringify({ status: "success", mode: "playing", message: "Advanced slides via showNext()", activeIndex: currentNum });
                } else {
                    var currentIndex = doc.currentSlide().slideNumber();
                    var nextSlide = null;
                    for (var i = currentIndex; i < doc.slides.length; i++) {
                        if (!doc.slides[i].skipped()) {
                            nextSlide = doc.slides[i];
                            break;
                        }
                    }
                    if (nextSlide) {
                        doc.currentSlide = nextSlide;
                        var currentNum = nextSlide.slideNumber();
                        return JSON.stringify({ status: "success", mode: "editing", message: "Moved to slide " + currentNum, activeIndex: currentNum });
                    } else {
                        var currentNum = doc.currentSlide().slideNumber();
                        return JSON.stringify({ error: "Already on the last non-skipped slide", activeIndex: currentNum });
                    }
                }
            } catch (err) {
                return JSON.stringify({ error: "Error handling next: " + err.message });
            }
        })()
    `);
};

inPrev.onTriggered = () =>
{
    runJxaCommand("Previous Slide", `
        (function() {
            try {
                var keynote = Application('Keynote');
                if (!keynote.running()) {
                    return JSON.stringify({ error: "Keynote is not running" });
                }
                if (keynote.documents.length === 0) {
                    return JSON.stringify({ error: "No document is open in Keynote" });
                }
                var doc = keynote.documents[0];
                if (keynote.playing()) {
                    doc.showPrevious();
                    var currentNum = doc.currentSlide().slideNumber();
                    return JSON.stringify({ status: "success", mode: "playing", message: "Went back slides via showPrevious()", activeIndex: currentNum });
                } else {
                    var currentIndex = doc.currentSlide().slideNumber();
                    var prevSlide = null;
                    for (var i = currentIndex - 2; i >= 0; i--) {
                        if (!doc.slides[i].skipped()) {
                            prevSlide = doc.slides[i];
                            break;
                        }
                    }
                    if (prevSlide) {
                        doc.currentSlide = prevSlide;
                        var currentNum = prevSlide.slideNumber();
                        return JSON.stringify({ status: "success", mode: "editing", message: "Moved to slide " + currentNum, activeIndex: currentNum });
                    } else {
                        var currentNum = doc.currentSlide().slideNumber();
                        return JSON.stringify({ error: "Already on the first non-skipped slide", activeIndex: currentNum });
                    }
                }
            } catch (err) {
                return JSON.stringify({ error: "Error handling previous: " + err.message });
            }
        })()
    `);
};

inGoto.onTriggered = () =>
{
    const slideNum = parseInt(inSlideNumber.get(), 10);
    if (isNaN(slideNum) || slideNum < 1)
    {
        setError("Invalid 'Slide Number' (must be >= 1).");
        return;
    }

    runJxaCommand("Go To " + slideNum, `
        (function() {
            try {
                var keynote = Application('Keynote');
                if (!keynote.running()) {
                    return JSON.stringify({ error: "Keynote is not running" });
                }
                if (keynote.documents.length === 0) {
                    return JSON.stringify({ error: "No document is open in Keynote" });
                }
                var doc = keynote.documents[0];
                var slideNum = ${slideNum};
                var targetSlide = null;
                var count = 0;
                for (var i = 0; i < doc.slides.length; i++) {
                    if (!doc.slides[i].skipped()) {
                        count++;
                        if (count === slideNum) {
                            targetSlide = doc.slides[i];
                            break;
                        }
                    }
                }
                if (!targetSlide) {
                    return JSON.stringify({ error: "Non-skipped slide number " + slideNum + " not found." });
                }
                doc.currentSlide = targetSlide;
                return JSON.stringify({ status: "success", message: "Moved to slide " + slideNum, activeIndex: targetSlide.slideNumber() });
            } catch (err) {
                return JSON.stringify({ error: "Error in goto: " + err.message });
            }
        })()
    `);
};

inSetScene.onTriggered = () =>
{
    const setSlideNum = parseInt(inSlideNumber.get(), 10);
    const sceneName = inSceneName.get() || "";
    const uuid = inSceneUuid.get() || "";
    if (isNaN(setSlideNum) || setSlideNum < 1)
    {
        setError("Invalid 'Slide Number' (must be >= 1).");
        return;
    }

    runJxaCommand("Set Scene", `
        (function() {
            try {
                var keynote = Application('Keynote');
                if (!keynote.running()) {
                    return JSON.stringify({ error: "Keynote is not running" });
                }
                if (keynote.documents.length === 0) {
                    return JSON.stringify({ error: "No document is open in Keynote" });
                }
                var doc = keynote.documents[0];
                var slideNumber = ${setSlideNum};
                var sceneName = ${JSON.stringify(sceneName)};
                var uuid = ${JSON.stringify(uuid)};

                var targetSlide = null;
                var count = 0;
                for (var i = 0; i < doc.slides.length; i++) {
                    if (!doc.slides[i].skipped()) {
                        count++;
                        if (count === slideNumber) {
                            targetSlide = doc.slides[i];
                            break;
                        }
                    }
                }
                if (!targetSlide) {
                    return JSON.stringify({ error: "Non-skipped slide number " + slideNumber + " not found." });
                }

                try { doc.stop(); } catch (e) {}
                try { keynote.stop(doc); } catch (e) {}

                var slide = targetSlide;
                var notes = slide.presenterNotes() || "";
                var metadata = {};
                var cleanNotes = notes;

                var delimiterIndex = notes.indexOf("|||");
                if (delimiterIndex !== -1) {
                    var metaString = notes.substring(0, delimiterIndex).trim();
                    cleanNotes = notes.substring(delimiterIndex + 3).trim();
                    try {
                        metadata = JSON.parse(metaString);
                    } catch (e) {
                        metadata = {};
                        cleanNotes = notes;
                    }
                }

                metadata.Scene = sceneName;
                if (!metadata.Id && uuid) metadata.Id = uuid;
                if (!metadata.Name) metadata.Name = "Slide " + slideNumber;
                if (!metadata.Section) metadata.Section = "";

                var updatedNotes = JSON.stringify(metadata) + "\\n|||\\n" + cleanNotes;
                slide.presenterNotes = updatedNotes;
                doc.currentSlide = slide;

                return JSON.stringify({
                    status: "success",
                    message: "Updated slide " + slideNumber + " with scene " + sceneName,
                    activeIndex: slide.slideNumber()
                });
            } catch (err) {
                return JSON.stringify({ error: "Error updating slide scene: " + err.message });
            }
        })()
    `);
};

inGetActiveIndex.onTriggered = () =>
{
    runJxaCommand("Get Active Index", `
        (function() {
            try {
                var keynote = Application('Keynote');
                if (!keynote.running()) {
                    return JSON.stringify({ error: "Keynote is not running" });
                }
                if (keynote.documents.length === 0) {
                    return JSON.stringify({ error: "No document is open in Keynote" });
                }
                var doc = keynote.documents[0];
                var currentNum = doc.currentSlide().slideNumber();
                return JSON.stringify({ activeIndex: currentNum });
            } catch (err) {
                return JSON.stringify({ error: err.message });
            }
        })()
    `);
};

inGetSlides.onTriggered = () =>
{
    runJxaCommand("Get Slides", `
        (function() {
            try {
                var keynote = Application('Keynote');
                if (!keynote.running()) {
                    return JSON.stringify({ error: "Keynote is not running" });
                }
                if (keynote.documents.length === 0) {
                    return JSON.stringify({ error: "No presentation open in Keynote" });
                }
                var doc = keynote.documents[0];
                var slidesData = [];
                var nonSkippedCount = 0;

                for (var i = 0; i < doc.slides.length; i++) {
                    var slide = doc.slides[i];
                    if (slide.skipped()) continue;

                    nonSkippedCount++;
                    var notes = slide.presenterNotes() || "";
                    var metadata = {};
                    var cleanNotes = notes;

                    var delimiterIndex = notes.indexOf("|||");
                    if (delimiterIndex !== -1) {
                        var metaString = notes.substring(0, delimiterIndex).trim();
                        cleanNotes = notes.substring(delimiterIndex + 3).trim();
                        try {
                            metadata = JSON.parse(metaString);
                        } catch (e) {
                            metadata = {};
                            cleanNotes = notes;
                        }
                    }

                    slidesData.push({
                        Index: nonSkippedCount,
                        AbsoluteIndex: i + 1,
                        Name: metadata.Name || ("Slide " + nonSkippedCount),
                        Scene: metadata.Scene || "",
                        Section: metadata.Section || "",
                        Id: metadata.Id || null,
                        Notes: cleanNotes
                    });
                }

                var currentNum = doc.currentSlide().slideNumber();
                return JSON.stringify({
                    ActiveIndex: currentNum,
                    activeIndex: currentNum,
                    Slides: slidesData
                });
            } catch (err) {
                return JSON.stringify({ error: "Failed getting slides: " + err.message });
            }
        })()
    `);
};

op.onDelete = () =>
{
    isDeleted = true;
    if (activeChild)
    {
        try
        {
            activeChild.kill();
        }
        catch (e)
        {
            // Ignore errors killing exited process
        }
        activeChild = null;
    }
};
