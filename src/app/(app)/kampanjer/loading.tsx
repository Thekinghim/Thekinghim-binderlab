import { V2PageSkeleton } from "@/components/v2/skeleton";

/** Medan Kampanjer hämtas: rubriken och korten som skeleton direkt vid trycket. */
export default function KampanjerLoading() {
  return <V2PageSkeleton label="Laddar kampanjer" main={[4, 4]} />;
}
