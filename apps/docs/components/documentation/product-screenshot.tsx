// Actual Wrenly workspace screenshots showing live product views.
import Image from "next/image";
const screenshots = {
  preview: {
    file: "workspace-preview.png",
    width: 1864,
    height: 998,
    alt: "Wrenly workspace showing a verified Laravel 13 build running in an isolated local preview alongside its Development database, source, and publishing controls",
    caption:
      "Wrenly workspace running a verified Laravel 13 build in an isolated local preview alongside its Development database, source, and publishing controls.",
  },
  source: {
    file: "workspace-source.png",
    width: 1440,
    height: 1000,
    alt: "Selected revision source tree, code view, download action and retained failure diagnostics",
    caption:
      "Saved source and diagnostics remain available for any revision so you can inspect or download files directly.",
  },
  skills: {
    file: "skills-library.png",
    width: 1440,
    height: 1100,
    alt: "Skills library with a saved instruction document and explicit version controls",
    caption:
      "The Skills library with a reusable instruction document and explicit version controls.",
  },
  settings: {
    file: "project-settings.png",
    width: 1440,
    height: 1100,
    alt: "Project settings with General and Collaboration tabs, project details and Skill controls",
    caption:
      "Project settings showing General details, Collaboration access controls, and attached Skills.",
  },
} as const;
export function ProductScreenshot({
  name,
}: {
  name: keyof typeof screenshots;
}): React.JSX.Element {
  const image = screenshots[name];
  if (!image) throw new Error("Unknown documentation screenshot.");
  return (
    <figure className="docs-product-screenshot not-prose">
      <a
        href={`/screenshots/${image.file}`}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Open full-size screenshot: ${image.alt}`}
      >
        <Image
          unoptimized
          src={`/screenshots/${image.file}`}
          width={image.width}
          height={image.height}
          alt={image.alt}
          loading="lazy"
        />
      </a>
      <figcaption>
        {image.caption} <span>Open image ↗</span>
      </figcaption>
    </figure>
  );
}
