/**
 * Ops.Extension.Standalone.MacOs.PowerPointCli
 * Controls Microsoft PowerPoint on macOS via JavaScript for Automation (JXA) using op inputs.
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

const JXA_HELPERS = `
    function isSlideSkipped(slide) {
        try {
            var hiddenVal = slide.slideShowTransition.hidden;
            if (typeof hiddenVal === 'function') {
                return hiddenVal();
            }
            return !!hiddenVal;
        } catch (e) {
            return false;
        }
    }

    function getAdjustedActiveIndex(ppt, activePres) {
        try {
            var activeSlideIndex = 1;
            if (ppt.slideShowWindows.length > 0) {
                activeSlideIndex = ppt.slideShowWindows[0].slideshowView.slide.slideIndex();
            } else {
                activeSlideIndex = ppt.activeWindow.selection.slideRange.slideIndex();
            }
            return activeSlideIndex;
        } catch (e) {
            return 1;
        }
    }

    function getSlideBySequentialIndex(activePres, seqIndex) {
        var count = 0;
        for (var i = 0; i < activePres.slides.length; i++) {
            var slide = activePres.slides[i];
            if (!isSlideSkipped(slide)) {
                count++;
                if (count === seqIndex) {
                    return slide;
                }
            }
        }
        return null;
    }

    function getSlideNotes(slide) {
        try {
            var notesPage = slide.notesPage;
            for (var i = 0; i < notesPage.shapes.length; i++) {
                var shape = notesPage.shapes[i];
                var hasTf = shape.hasTextFrame;
                if (typeof hasTf === 'function') hasTf = hasTf();
                if (hasTf) {
                    var tf = shape.textFrame;
                    var hasTxt = tf.hasText;
                    if (typeof hasTxt === 'function') hasTxt = hasTxt();
                    if (hasTxt) {
                        var textRange = tf.textRange;
                        var content = textRange.content;
                        if (typeof content === 'function') {
                            return content();
                        }
                        return content || "";
                    }
                }
            }
        } catch (e) {
            return "";
        }
        return "";
    }

    function setSlideNotes(slide, text) {
        try {
            var notesPage = slide.notesPage;
            var tf = null;
            for (var i = 0; i < notesPage.shapes.length; i++) {
                var shape = notesPage.shapes[i];
                var hasTf = shape.hasTextFrame;
                if (typeof hasTf === 'function') hasTf = hasTf();
                if (hasTf) {
                    tf = shape.textFrame;
                    break;
                }
            }
            if (tf) {
                var textRange = tf.textRange;
                textRange.content = text;
                return true;
            }
        } catch (e) {}
        return false;
    }
`;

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
    op.logError("[PowerPointCli] Error:", msg);
    outErrorMsg.set(msg);
    op.setUiAttrib({ extendTitle: "Error" });
    outError.trigger();
}

function runJxaCommand(commandName, jxaCode)
{
    if (isDeleted) return;

    if (activeChild)
    {
        op.logWarn("[PowerPointCli] Another PowerPoint command is already running.");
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
                var ppt = Application('Microsoft PowerPoint');
                ppt.activate();
                return JSON.stringify({ status: "success", message: "PowerPoint started" });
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
                var ppt = Application('Microsoft PowerPoint');
                if (ppt.running()) {
                    ppt.quit();
                    return JSON.stringify({ status: "success", message: "PowerPoint stopped" });
                }
                return JSON.stringify({ error: "PowerPoint was not running" });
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
                var ppt = Application('Microsoft PowerPoint');
                if (!ppt.running()) {
                    return JSON.stringify({ error: "PowerPoint is not running" });
                }
                if (ppt.presentations.length === 0) {
                    return JSON.stringify({ error: "No presentation open in PowerPoint" });
                }
                var activePres = ppt.activePresentation;
                ppt.runSlideShow(activePres.slideShowSettings);
                ${JXA_HELPERS}
                return JSON.stringify({ status: "success", message: "Started presentation slideshow", activeIndex: getAdjustedActiveIndex(ppt, activePres) });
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
                var ppt = Application('Microsoft PowerPoint');
                if (!ppt.running()) {
                    return JSON.stringify({ error: "PowerPoint is not running" });
                }
                if (ppt.presentations.length === 0) {
                    return JSON.stringify({ error: "No presentation open in PowerPoint" });
                }
                var activePres = ppt.activePresentation;
                ${JXA_HELPERS}

                if (ppt.slideShowWindows.length > 0) {
                    var view = ppt.slideShowWindows[0].slideshowView;
                    view.goToNextSlide();
                    return JSON.stringify({ status: "success", mode: "playing", message: "Advanced slides", activeIndex: getAdjustedActiveIndex(ppt, activePres) });
                } else {
                    var currentSlideIndex = ppt.activeWindow.selection.slideRange.slideIndex();
                    var nextSlide = null;
                    for (var i = currentSlideIndex; i < activePres.slides.length; i++) {
                        var slide = activePres.slides[i];
                        if (!isSlideSkipped(slide)) {
                            nextSlide = slide;
                            break;
                        }
                    }
                    if (nextSlide) {
                        nextSlide.select();
                        var adjusted = getAdjustedActiveIndex(ppt, activePres);
                        return JSON.stringify({ status: "success", mode: "editing", message: "Moved to slide " + adjusted, activeIndex: adjusted });
                    } else {
                        return JSON.stringify({ error: "Already on the last non-skipped slide", activeIndex: getAdjustedActiveIndex(ppt, activePres) });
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
                var ppt = Application('Microsoft PowerPoint');
                if (!ppt.running()) {
                    return JSON.stringify({ error: "PowerPoint is not running" });
                }
                if (ppt.presentations.length === 0) {
                    return JSON.stringify({ error: "No presentation open in PowerPoint" });
                }
                var activePres = ppt.activePresentation;
                ${JXA_HELPERS}

                if (ppt.slideShowWindows.length > 0) {
                    var view = ppt.slideShowWindows[0].slideshowView;
                    view.goToPreviousSlide();
                    return JSON.stringify({ status: "success", mode: "playing", message: "Went back slides", activeIndex: getAdjustedActiveIndex(ppt, activePres) });
                } else {
                    var currentSlideIndex = ppt.activeWindow.selection.slideRange.slideIndex();
                    var prevSlide = null;
                    for (var i = currentSlideIndex - 2; i >= 0; i--) {
                        var slide = activePres.slides[i];
                        if (!isSlideSkipped(slide)) {
                            prevSlide = slide;
                            break;
                        }
                    }
                    if (prevSlide) {
                        prevSlide.select();
                        var adjusted = getAdjustedActiveIndex(ppt, activePres);
                        return JSON.stringify({ status: "success", mode: "editing", message: "Moved to slide " + adjusted, activeIndex: adjusted });
                    } else {
                        return JSON.stringify({ error: "Already on the first non-skipped slide", activeIndex: getAdjustedActiveIndex(ppt, activePres) });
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
                var ppt = Application('Microsoft PowerPoint');
                if (!ppt.running()) {
                    return JSON.stringify({ error: "PowerPoint is not running" });
                }
                if (ppt.presentations.length === 0) {
                    return JSON.stringify({ error: "No presentation open in PowerPoint" });
                }
                var activePres = ppt.activePresentation;
                var slideNum = ${slideNum};
                ${JXA_HELPERS}

                var targetSlide = getSlideBySequentialIndex(activePres, slideNum);
                if (!targetSlide) {
                    return JSON.stringify({ error: "Non-skipped slide number " + slideNum + " not found." });
                }

                if (ppt.slideShowWindows.length > 0) {
                    var view = ppt.slideShowWindows[0].slideshowView;
                    var lastIdx = -1;
                    var attempts = 0;
                    while (attempts < 100) {
                        var currentIdx = view.slide.slideIndex();
                        var targetIdx = targetSlide.slideIndex();
                        if (currentIdx === targetIdx || currentIdx === lastIdx) {
                            break;
                        }
                        lastIdx = currentIdx;
                        if (currentIdx < targetIdx) {
                            view.goToNextSlide();
                        } else {
                            view.goToPreviousSlide();
                        }
                        attempts++;
                    }
                } else {
                    targetSlide.select();
                }

                return JSON.stringify({ status: "success", message: "Moved to slide " + slideNum, activeIndex: targetSlide.slideIndex() });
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
                var ppt = Application('Microsoft PowerPoint');
                if (!ppt.running()) {
                    return JSON.stringify({ error: "PowerPoint is not running" });
                }
                if (ppt.presentations.length === 0) {
                    return JSON.stringify({ error: "No presentation open in PowerPoint" });
                }
                var activePres = ppt.activePresentation;
                var slideNumber = ${setSlideNum};
                var sceneName = ${JSON.stringify(sceneName)};
                var uuid = ${JSON.stringify(uuid)};
                ${JXA_HELPERS}

                var targetSlide = getSlideBySequentialIndex(activePres, slideNumber);
                if (!targetSlide) {
                    return JSON.stringify({ error: "Non-skipped slide number " + slideNumber + " not found." });
                }

                try {
                    if (ppt.slideShowWindows.length > 0) {
                        ppt.slideShowWindows[0].slideshowView.exitSlideShow();
                    }
                } catch (e) {}

                var notes = getSlideNotes(targetSlide) || "";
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
                setSlideNotes(targetSlide, updatedNotes);

                if (ppt.slideShowWindows.length === 0) {
                    targetSlide.select();
                }

                return JSON.stringify({
                    status: "success",
                    message: "Updated slide " + slideNumber + " with scene " + sceneName,
                    activeIndex: targetSlide.slideIndex()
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
                var ppt = Application('Microsoft PowerPoint');
                if (!ppt.running()) {
                    return JSON.stringify({ error: "PowerPoint is not running" });
                }
                if (ppt.presentations.length === 0) {
                    return JSON.stringify({ error: "No presentation open in PowerPoint" });
                }
                var activePres = ppt.activePresentation;
                ${JXA_HELPERS}
                var adjusted = getAdjustedActiveIndex(ppt, activePres);
                return JSON.stringify({ activeIndex: adjusted });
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
                var ppt = Application('Microsoft PowerPoint');
                if (!ppt.running()) {
                    return JSON.stringify({ error: "PowerPoint is not running" });
                }
                if (ppt.presentations.length === 0) {
                    return JSON.stringify({ error: "No presentation open in PowerPoint" });
                }
                var activePres = ppt.activePresentation;
                var slidesData = [];
                var nonSkippedCount = 0;
                ${JXA_HELPERS}

                for (var i = 0; i < activePres.slides.length; i++) {
                    var slide = activePres.slides[i];
                    if (isSlideSkipped(slide)) continue;

                    nonSkippedCount++;
                    var notes = getSlideNotes(slide) || "";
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

                var adjustedActiveIndex = getAdjustedActiveIndex(ppt, activePres);
                return JSON.stringify({
                    ActiveIndex: adjustedActiveIndex,
                    activeIndex: adjustedActiveIndex,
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
